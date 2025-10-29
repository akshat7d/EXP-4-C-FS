// ticket-system.js
// Concurrent Ticket Booking System with Seat Locking and Confirmation
// -------------------------------------------------------------
// - Node.js + Express server
// - In-memory seat store (no DB/files)
// - Endpoints: view seats, lock seat, confirm booking, release lock
// - Locks auto-expire after LOCK_TTL_MS (default 60 seconds)
// - Each lock has a lockId (UUID) so only the locker can confirm/release
// - Basic concurrency-safety by performing checks synchronously on seat object

const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const LOCK_TTL_MS = 60 * 1000; // 60 seconds

// Simple helper to generate unique IDs
function genId(prefix = '') {
  // crypto.randomUUID() is available on modern Node; fallback if unavailable
  if (crypto.randomUUID) return prefix + crypto.randomUUID();
  return prefix + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// Seat states:
// "available" -> free to lock
// "locked" -> temporarily locked (lockId, lockedBy, expiresAt)
// "booked" -> confirmed (bookedBy, bookedAt)
class Seat {
  constructor(id, label) {
    this.id = id;
    this.label = label;
    this.state = 'available';
    // properties set when locked or booked:
    // locked: { lockId, lockedBy, expiresAt, timeoutRef }
    // booked: { bookingId, bookedBy, bookedAt }
    this.meta = {};
  }
}

// In-memory seats - initialize example layout
const seats = {};
function initSeats() {
  // Example: Rows A..C, seats 1..5 => 15 seats
  const rows = ['A','B','C'];
  const perRow = 5;
  for (const r of rows) {
    for (let n = 1; n <= perRow; n++) {
      const label = `${r}${n}`;
      const id = genId('seat-');
      seats[id] = new Seat(id, label);
    }
  }
}
initSeats();

// Utility: cleanup expired lock for a seat (if it's expired when checked)
function cleanupExpiredLockIfAny(seat) {
  if (seat.state !== 'locked') return;
  const now = Date.now();
  if (!seat.meta.expiresAt || seat.meta.expiresAt > now) return;
  // expired
  if (seat.meta.timeoutRef) clearTimeout(seat.meta.timeoutRef);
  seat.state = 'available';
  seat.meta = {};
}

// Internal function to release a lock (called on expiry or manual release)
function releaseLockInternal(seatId, reason = 'expired') {
  const seat = seats[seatId];
  if (!seat) return;
  // Only act if locked
  if (seat.state !== 'locked') return;
  // Clear timeout if present
  if (seat.meta.timeoutRef) {
    try { clearTimeout(seat.meta.timeoutRef); } catch(e) {}
  }
  // reset seat
  seat.state = 'available';
  // Optionally you could log reason or notify user; for now we just clear meta
  seat.meta = {};
  // For debugging
  // console.log(`Lock on seat ${seat.label} (${seatId}) released due to: ${reason}`);
}

// Endpoint: list seats
// GET /seats
// Optional query params:
//  - available=true  -> only available seats
//  - state=locked|available|booked -> filter by state
app.get('/seats', (req, res) => {
  const { available, state } = req.query;
  const now = Date.now();

  const list = Object.values(seats).map(seat => {
    // Make sure we reflect lock expiry before returning
    cleanupExpiredLockIfAny(seat);

    const publicSeat = {
      id: seat.id,
      label: seat.label,
      state: seat.state
    };

    if (seat.state === 'locked') {
      publicSeat.lockedBy = seat.meta.lockedBy;
      publicSeat.expiresAt = seat.meta.expiresAt;
      publicSeat.timeLeftMs = Math.max(0, seat.meta.expiresAt - now);
    }
    if (seat.state === 'booked') {
      publicSeat.bookedBy = seat.meta.bookedBy;
      publicSeat.bookedAt = seat.meta.bookedAt;
      publicSeat.bookingId = seat.meta.bookingId;
    }
    return publicSeat;
  });

  let filtered = list;
  if (available === 'true') filtered = filtered.filter(s => s.state === 'available');
  if (state) filtered = filtered.filter(s => s.state === state);

  res.json({ success: true, count: filtered.length, data: filtered });
});

// Endpoint: get single seat status
// GET /seats/:seatId
app.get('/seats/:seatId', (req, res) => {
  const seat = seats[req.params.seatId];
  if (!seat) {
    return res.status(404).json({ success: false, message: 'Seat not found' });
  }
  cleanupExpiredLockIfAny(seat);

  const now = Date.now();
  const result = {
    id: seat.id,
    label: seat.label,
    state: seat.state
  };
  if (seat.state === 'locked') {
    result.lockedBy = seat.meta.lockedBy;
    result.expiresAt = seat.meta.expiresAt;
    result.timeLeftMs = Math.max(0, seat.meta.expiresAt - now);
  }
  if (seat.state === 'booked') {
    result.bookedBy = seat.meta.bookedBy;
    result.bookedAt = seat.meta.bookedAt;
    result.bookingId = seat.meta.bookingId;
  }
  res.json({ success: true, data: result });
});

// Endpoint: lock a seat
// POST /lock
// Body: { seatId: string, userId: string }
// Returns lockId and expiry if succeeded
app.post('/lock', (req, res) => {
  const { seatId, userId } = req.body;
  if (!seatId || !userId) {
    return res.status(400).json({ success: false, message: '"seatId" and "userId" are required in body' });
  }
  const seat = seats[seatId];
  if (!seat) return res.status(404).json({ success: false, message: 'Seat not found' });

  // Ensure we account for expired locks first
  cleanupExpiredLockIfAny(seat);

  // Now attempt to acquire lock
  if (seat.state === 'booked') {
    return res.status(400).json({ success: false, message: 'Seat already booked' });
  }
  if (seat.state === 'locked') {
    return res.status(409).json({
      success: false,
      message: 'Seat is currently locked',
      lockedBy: seat.meta.lockedBy,
      expiresAt: seat.meta.expiresAt
    });
  }

  // Acquire lock synchronously
  const lockId = genId('lock-');
  const expiresAt = Date.now() + LOCK_TTL_MS;

  // setup auto-release timeout
  const timeoutRef = setTimeout(() => {
    releaseLockInternal(seatId, 'auto-expiry');
  }, LOCK_TTL_MS);

  seat.state = 'locked';
  seat.meta = {
    lockId,
    lockedBy: userId,
    expiresAt,
    timeoutRef
  };

  res.status(200).json({
    success: true,
    message: 'Lock acquired',
    data: {
      seatId: seat.id,
      label: seat.label,
      lockId,
      expiresAt
    }
  });
});

// Endpoint: confirm booking
// POST /confirm
// Body: { seatId: string, userId: string, lockId: string }
// Only locker (matching lockId and userId) may confirm
app.post('/confirm', (req, res) => {
  const { seatId, userId, lockId } = req.body;
  if (!seatId || !userId || !lockId) {
    return res.status(400).json({ success: false, message: '"seatId", "userId", and "lockId" are required' });
  }
  const seat = seats[seatId];
  if (!seat) return res.status(404).json({ success: false, message: 'Seat not found' });

  // cleanup expired lock if expired
  cleanupExpiredLockIfAny(seat);

  if (seat.state === 'available') {
    return res.status(400).json({ success: false, message: 'Seat is not locked' });
  }
  if (seat.state === 'booked') {
    return res.status(400).json({ success: false, message: 'Seat already booked' });
  }

  // seat.state === 'locked' now
  if (seat.meta.lockId !== lockId) {
    return res.status(403).json({ success: false, message: 'Invalid lockId for this seat' });
  }
  if (seat.meta.lockedBy !== userId) {
    return res.status(403).json({ success: false, message: 'This lock is owned by a different user' });
  }
  // All good -> confirm booking
  if (seat.meta.timeoutRef) {
    try { clearTimeout(seat.meta.timeoutRef); } catch (e) {}
  }
  const bookingId = genId('booking-');
  seat.state = 'booked';
  seat.meta = {
    bookingId,
    bookedBy: userId,
    bookedAt: Date.now()
  };

  res.json({
    success: true,
    message: 'Seat successfully booked',
    data: {
      seatId: seat.id,
      label: seat.label,
      bookingId,
      bookedBy: userId
    }
  });
});

// Endpoint: release lock manually (if user cancels)
// POST /release
// Body: { seatId: string, userId: string, lockId: string }
// Only owner can release
app.post('/release', (req, res) => {
  const { seatId, userId, lockId } = req.body;
  if (!seatId || !userId || !lockId) {
    return res.status(400).json({ success: false, message: '"seatId", "userId", and "lockId" are required' });
  }
  const seat = seats[seatId];
  if (!seat) return res.status(404).json({ success: false, message: 'Seat not found' });

  cleanupExpiredLockIfAny(seat);

  if (seat.state !== 'locked') {
    return res.status(400).json({ success: false, message: 'Seat is not locked' });
  }
  if (seat.meta.lockId !== lockId) {
    return res.status(403).json({ success: false, message: 'Invalid lockId' });
  }
  if (seat.meta.lockedBy !== userId) {
    return res.status(403).json({ success: false, message: 'Lock owned by a different user' });
  }

  // release
  if (seat.meta.timeoutRef) {
    try { clearTimeout(seat.meta.timeoutRef); } catch(e){}
  }
  seat.state = 'available';
  seat.meta = {};

  res.json({ success: true, message: 'Lock released, seat is now available' });
});

// Helper: reset all seats (dev/test only)
// POST /admin/reset
app.post('/admin/reset', (req, res) => {
  // clear timers and re-init
  for (const seat of Object.values(seats)) {
    if (seat.meta && seat.meta.timeoutRef) {
      try { clearTimeout(seat.meta.timeoutRef); } catch (e) {}
    }
  }
  Object.keys(seats).forEach(k => delete seats[k]);
  initSeats();
  res.json({ success: true, message: 'All seats reset' });
});

// Start server
app.listen(PORT, () => {
  console.log(`🎟️  Ticket booking API running on http://localhost:${PORT}`);
  console.log(`   - Lock TTL: ${LOCK_TTL_MS/1000}s`);
});
