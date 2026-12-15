const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json({ limit: '8mb' })); // base64 images can be large
app.use(express.static(path.join(__dirname)));

const games = new Map();

function randomId(len) {
  return crypto.randomBytes(len).toString('base64url').slice(0, len).toUpperCase();
}

// Create or update a game (client supplies stable ID; merge instead of replace)
app.post('/api/games', (req, res) => {
  const { id, name, players } = req.body;
  if (!players || players.length < 2) {
    return res.status(400).json({ error: 'Need at least 2 players' });
  }
  const gameId = (id && /^[A-Z0-9_-]{4,12}$/.test(id)) ? id : randomId(6);

  const existing = games.get(gameId);
  if (existing) {
    // Merge: preserve submitted gift data for existing players, add new ones
    const existingById = new Map(existing.players.map(p => [p.id, p]));
    existing.players = players.map(p => {
      const ep = existingById.get(p.id);
      return ep ? { ...ep, name: p.name, active: true } : { id: p.id, name: p.name, submitted: false, gift: null, active: true };
    });
    existing.name = name || existing.name;
    const active = existing.players.filter(p => p.active);
    existing.phase = active.length > 0 && active.every(p => p.submitted) ? 'ready' : 'submit';
    return res.json({ gameId });
  }

  games.set(gameId, {
    id: gameId,
    name: name || 'White Elephant',
    players: players.map(p => ({ id: p.id, name: p.name, submitted: false, gift: null, active: true })),
    phase: 'submit',
    created: Date.now(),
  });
  res.json({ gameId });
});

// Get game details (for join page)
app.get('/api/games/:id', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found' });
  res.json({
    id: g.id,
    name: g.name,
    phase: g.phase,
    players: g.players.filter(p => p.active).map(p => ({
      id: p.id, name: p.name, submitted: p.submitted,
    })),
  });
});

// Get submitted gift data (host uses this to restore _remoteGifts after reconnect)
app.get('/api/games/:id/gifts', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found' });
  const submitted = g.players.filter(p => p.active && p.submitted);
  res.json({
    gifts: submitted.map(p => ({ ...p.gift, submitterId: p.id })),
    allDone: g.phase === 'ready',
  });
});

// Restore gifts from client cache after a server restart
app.post('/api/games/:id/restore-gifts', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found' });
  const { gifts } = req.body;
  if (!Array.isArray(gifts)) return res.status(400).json({ error: 'gifts must be an array' });

  let restored = 0;
  gifts.forEach(item => {
    const p = g.players.find(p => String(p.id) === String(item.submitterId) && p.active && !p.submitted);
    if (p && item.title) {
      p.submitted = true;
      p.gift = { title: item.title, image: item.image || null, url: item.url || '', boxColor: item.boxColor, ribbonColor: item.ribbonColor, bow: item.bow };
      restored++;
    }
  });

  const active = g.players.filter(p => p.active);
  const submittedCount = active.filter(p => p.submitted).length;
  const allDone = submittedCount === active.length && active.length > 0;
  if (allDone) g.phase = 'ready';

  res.json({ ok: true, restored, submitted: submittedCount, total: active.length, allDone });
});

// Remove a player from the submission phase
app.delete('/api/games/:id/players/:pid', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found' });
  const p = g.players.find(p => String(p.id) === req.params.pid);
  if (!p) return res.status(404).json({ error: 'Player not found' });

  p.active = false;

  const active = g.players.filter(p => p.active);
  const submittedCount = active.filter(p => p.submitted).length;
  const allDone = active.length > 0 && submittedCount === active.length;
  if (allDone) g.phase = 'ready';

  io.to(req.params.id).emit('player_updated', {
    playerId: p.id,
    removed: true,
    total: active.length,
    submitted: submittedCount,
    allDone,
    gifts: allDone ? active.map(p => ({ ...p.gift, submitterId: p.id })) : null,
  });

  res.json({ ok: true });
});

// Submit a gift
app.post('/api/games/:id/submit/:pid', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found' });
  const p = g.players.find(p => String(p.id) === req.params.pid && p.active);
  if (!p) return res.status(404).json({ error: 'Player not found or removed' });

  const { title, image, url, boxColor, ribbonColor, bow } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });

  p.submitted = true;
  p.gift = { title, image: image || null, url: url || '', boxColor, ribbonColor, bow };

  const active = g.players.filter(p => p.active);
  const submittedCount = active.filter(p => p.submitted).length;
  const allDone = submittedCount === active.length;
  if (allDone) g.phase = 'ready';

  const payload = { name: p.name, total: active.length, submitted: submittedCount, allDone };
  if (allDone) payload.gifts = active.map(p => ({ ...p.gift, submitterId: p.id }));

  io.to(req.params.id).emit('gift_submitted', payload);
  // Emit individual gift data so the host browser can cache it in localStorage
  io.to(req.params.id).emit('gift_data', { submitterId: p.id, gift: p.gift });
  res.json({ ok: true });
});

io.on('connection', socket => {
  socket.on('join_game', gameId => socket.join(gameId));
});

// Clean up games older than 24 hours
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, g] of games) {
    if (g.created < cutoff) games.delete(id);
  }
}, 60 * 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Listening on port ${PORT}`));
