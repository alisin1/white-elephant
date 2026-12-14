const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname)));

const rooms = new Map();

function randomId(len) {
  return crypto.randomBytes(len).toString('base64url').slice(0, len).toUpperCase();
}

app.post('/api/rooms', (req, res) => {
  const { players } = req.body;
  if (!players || players.length < 2) {
    return res.status(400).json({ error: 'Need at least 2 players' });
  }
  const roomId = randomId(6);
  const tokenMap = {};
  players.forEach(p => {
    tokenMap[randomId(10)] = { playerId: p.id, name: p.name, submitted: false, gift: null };
  });
  rooms.set(roomId, { tokenMap, created: Date.now() });
  const tokens = Object.entries(tokenMap).map(([token, p]) => ({
    token, playerId: p.playerId, name: p.name,
  }));
  res.json({ roomId, tokens });
});

app.get('/api/rooms/:roomId/token/:token', (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  const td = room.tokenMap[req.params.token];
  if (!td) return res.status(404).json({ error: 'Invalid token' });
  res.json({ name: td.name, submitted: td.submitted });
});

app.post('/api/rooms/:roomId/submit/:token', (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  const td = room.tokenMap[req.params.token];
  if (!td) return res.status(404).json({ error: 'Invalid token' });
  if (td.submitted) return res.status(409).json({ error: 'Already submitted' });

  const { title, image, url, boxColor, ribbonColor, bow } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });

  td.submitted = true;
  td.gift = { title, image: image || null, url: url || '', boxColor, ribbonColor, bow };

  const all = Object.values(room.tokenMap);
  const submittedCount = all.filter(t => t.submitted).length;
  const allDone = submittedCount === all.length;

  const payload = { name: td.name, total: all.length, submitted: submittedCount, allDone };
  if (allDone) {
    payload.gifts = all.map(t => ({ ...t.gift, submitterId: t.playerId }));
  }

  io.to(req.params.roomId).emit('gift_submitted', payload);
  res.json({ ok: true });
});

io.on('connection', socket => {
  socket.on('join_room', roomId => socket.join(roomId));
});

setInterval(() => {
  const cutoff = Date.now() - 8 * 60 * 60 * 1000;
  for (const [id, room] of rooms) {
    if (room.created < cutoff) rooms.delete(id);
  }
}, 60 * 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Listening on port ${PORT}`));
