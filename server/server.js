// server/server.js
require("dotenv").config();
const http = require("http");
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");

const User = require("./models/User");
const authRoutes = require("./routes/auth");

const app = express();
const PORT = process.env.PORT || 8000;
const JWT_SECRET = process.env.JWT_SECRET || "change-me-in-env";
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(cors({ origin: ALLOWED_ORIGINS.includes("*") ? true : ALLOWED_ORIGINS }));
app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/api", authRoutes);

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGINS.includes("*") ? true : ALLOWED_ORIGINS,
    methods: ["GET", "POST"]
  }
});

// --- TRIO Card Engine ---
const SUITS = ["S", "H", "D", "C"];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, "J", "Q", "K", "A"];

function createDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ suit: s, rank: r });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function rankToNum(rank) {
  return typeof rank === "number" ? rank : null;
}

function cardPoints(rank) {
  return typeof rank === "number" ? rank : 10;
}

function evaluateHand(cards) {
  const nums = cards.map((c) => rankToNum(c.rank));
  const isSequence =
    nums.every((n) => n !== null) &&
    (() => {
      const sorted = [...nums].sort((a, b) => a - b);
      return sorted[1] === sorted[0] + 1 && sorted[2] === sorted[1] + 1;
    })();

  const counts = new Map();
  for (const c of cards) counts.set(c.rank, (counts.get(c.rank) || 0) + 1);

  const canceledRanks = new Set();
  for (const [rank, count] of counts.entries()) {
    if (count >= 2) canceledRanks.add(rank);
  }

  let score = 0;
  for (const c of cards) {
    if (!canceledRanks.has(c.rank)) score += cardPoints(c.rank);
  }

  return { isSequence, score, canceledRanks: [...canceledRanks] };
}

// --- Room State (In-Memory) ---
const rooms = new Map(); // roomId -> room

function roomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? roomCode() : code;
}

function serializeLobby() {
  return [...rooms.values()].map((r) => ({
    id: r.id,
    name: r.name,
    host: r.hostName,
    isPrivate: r.isPrivate,
    maxSeats: r.maxSeats,
    playerCount: r.players.length,
    status: r.status, // "WAITING" | "IN_PROGRESS"
    voiceEnabled: r.voiceEnabled
  }));
}

function broadcastLobby() {
  io.to("lobby").emit("lobby:rooms", serializeLobby());
}

function serializeRoomFor(room, socketId) {
  return {
    id: room.id,
    name: room.name,
    hostId: room.hostId,
    isPrivate: room.isPrivate,
    maxSeats: room.maxSeats,
    status: room.status,
    dealerId: room.dealerId,
    turnIndex: room.turnIndex,
    pot: room.pot,
    voiceEnabled: room.voiceEnabled,
    players: room.players.map((p) => ({
      socketId: p.socketId,
      userId: p.userId,
      username: p.username,
      cardCount: p.hand.length,
      hand: p.socketId === socketId ? p.hand : undefined,
      dropped: p.dropped,
      ready: p.ready
    }))
  };
}

function emitRoomState(room) {
  for (const p of room.players) {
    io.to(p.socketId).emit("room:state", serializeRoomFor(room, p.socketId));
  }
}

function startRound(room, dealerSocketId = null) {
  const deck = createDeck();
  room.status = "IN_PROGRESS";
  room.deck = deck;
  room.discard = [];
  room.dealerId = dealerSocketId || room.players[0]?.socketId || null;

  for (const p of room.players) {
    p.hand = [deck.pop(), deck.pop(), deck.pop()];
    p.dropped = false;

    const evalRes = evaluateHand(p.hand);
    if (evalRes.isSequence) {
      finishRound(room, [p.socketId], "INSTANT_SEQUENCE", { [p.socketId]: evalRes });
      return;
    }
  }

  const dealerIdx = Math.max(0, room.players.findIndex((p) => p.socketId === room.dealerId));
  room.turnIndex = (dealerIdx + 1) % room.players.length;
  emitRoomState(room);
  broadcastLobby();
}

async function finishRound(room, winnerIds, reason, evalMap) {
  room.status = "WAITING";

  const results = room.players.map((p) => {
    const ev = evalMap[p.socketId] || evaluateHand(p.hand);
    return {
      socketId: p.socketId,
      userId: p.userId,
      username: p.username,
      hand: p.hand,
      score: ev.score,
      isSequence: ev.isSequence,
      won: winnerIds.includes(p.socketId)
    };
  });

  // Loser = highest score (non-winner) shuffles next round
  const nonWinners = results.filter((r) => !r.won).sort((a, b) => b.score - a.score);
  const loser = nonWinners[0] || results[0];
  room.dealerId = loser ? loser.socketId : null;

  // Persist stats for authenticated users
  for (const r of results) {
    if (!r.userId) continue;
    const delta = r.won ? 18 : -12;
    await User.findByIdAndUpdate(r.userId, {
      $inc: { gamesPlayed: 1, wins: r.won ? 1 : 0, elo: delta }
    }).catch(() => {});
  }

  io.to(room.id).emit("round:end", {
    reason,
    winnerIds,
    loserSocketId: room.dealerId,
    results
  });
  emitRoomState(room);
  broadcastLobby();
}

// Optional JWT socket auth (allows guests too if desired)
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      socket.user = { id: payload.id, username: payload.username };
    } catch (_) {}
  }
  next();
});

io.on("connection", (socket) => {
  socket.data.username = socket.user?.username || `Guest_${socket.id.slice(0, 4)}`;
  socket.data.userId = socket.user?.id || null;
  socket.data.roomId = null;

  socket.join("lobby");
  socket.emit("lobby:rooms", serializeLobby());

  socket.on("lobby:refresh", () => {
    socket.emit("lobby:rooms", serializeLobby());
  });

  socket.on("room:create", ({ name, maxSeats = 6, isPrivate = false, voiceEnabled = true } = {}) => {
    leaveCurrentRoom(socket);
    const id = roomCode();
    const seats = Math.min(6, Math.max(2, Number(maxSeats) || 6));
    const room = {
      id,
      name: String(name || `${socket.data.username}'s Table`).slice(0, 28),
      hostId: socket.id,
      hostName: socket.data.username,
      isPrivate: Boolean(isPrivate),
      maxSeats: seats,
      voiceEnabled: Boolean(voiceEnabled),
      status: "WAITING",
      dealerId: null,
      turnIndex: 0,
      deck: [],
      discard: [],
      players: []
    };
    rooms.set(id, room);
    joinRoom(socket, id);
  });

  socket.on("room:join", ({ roomId }) => {
    const id = String(roomId || "").trim().toUpperCase();
    const room = rooms.get(id);
    if (!room) return socket.emit("error:msg", "Room not found.");
    if (room.players.length >= room.maxSeats) return socket.emit("error:msg", "Room is full.");
    if (room.status === "IN_PROGRESS") return socket.emit("error:msg", "Match already in progress.");
    leaveCurrentRoom(socket);
    joinRoom(socket, id);
  });

  socket.on("room:leave", () => {
    leaveCurrentRoom(socket);
    socket.join("lobby");
    socket.emit("lobby:rooms", serializeLobby());
  });

  socket.on("room:start", () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.hostId !== socket.id) return;
    if (room.players.length < 2) return socket.emit("error:msg", "Need at least 2 players.");
    startRound(room, room.dealerId);
  });

  // Draw 1 from deck, discard 1 (server-authoritative)
  socket.on("turn:draw_discard", ({ discardIndex }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.status !== "IN_PROGRESS") return;
    const current = room.players[room.turnIndex];
    if (!current || current.socketId !== socket.id) return;

    if (!room.deck.length) room.deck = createDeck();
    current.hand.push(room.deck.pop());

    const idx = Number(discardIndex);
    const safeIdx = idx >= 0 && idx < current.hand.length ? idx : current.hand.length - 1;
    const [discarded] = current.hand.splice(safeIdx, 1);
    room.discard.push(discarded);

    const ev = evaluateHand(current.hand);
    if (ev.isSequence) {
      finishRound(room, [current.socketId], "INSTANT_SEQUENCE", { [current.socketId]: ev });
      return;
    }

    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    emitRoomState(room);
  });

  // Early Drop / Challenge
  socket.on("turn:drop", () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.status !== "IN_PROGRESS") return;
    const dropper = room.players.find((p) => p.socketId === socket.id);
    if (!dropper) return;

    const evalMap = {};
    for (const p of room.players) evalMap[p.socketId] = evaluateHand(p.hand);

    const dropScore = evalMap[dropper.socketId].score;
    const others = room.players.filter((p) => p.socketId !== dropper.socketId);
    const canBeatOrTie = others.some((p) => evalMap[p.socketId].score <= dropScore);

    if (!canBeatOrTie) {
      finishRound(room, [dropper.socketId], "AUTO_WIN_DROP", evalMap);
    } else {
      // Showdown: lowest score wins
      let minScore = Infinity;
      for (const p of room.players) minScore = Math.min(minScore, evalMap[p.socketId].score);
      const winners = room.players.filter((p) => evalMap[p.socketId].score === minScore).map((p) => p.socketId);
      finishRound(room, winners, "SHOWDOWN", evalMap);
    }
  });

  // --- WebRTC Mesh Signaling (Scoped strictly to roomId) ---
  socket.on("webrtc:signal", ({ targetSocketId, signal }) => {
    const roomId = socket.data.roomId;
    if (!roomId || !targetSocketId) return;
    const room = rooms.get(roomId);
    if (!room || !room.players.some((p) => p.socketId === targetSocketId)) return;

    io.to(targetSocketId).emit("webrtc:signal", {
      fromSocketId: socket.id,
      signal
    });
  });

  socket.on("disconnect", () => {
    leaveCurrentRoom(socket);
  });
});

function joinRoom(socket, roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const existingPeers = room.players.map((p) => p.socketId);
  const player = {
    socketId: socket.id,
    userId: socket.data.userId,
    username: socket.data.username,
    hand: [],
    dropped: false,
    ready: false
  };
  room.players.push(player);
  socket.data.roomId = roomId;
  socket.leave("lobby");
  socket.join(roomId);

  socket.emit("webrtc:peers", { peers: existingPeers });
  socket.to(roomId).emit("webrtc:peer_joined", { peerSocketId: socket.id });

  emitRoomState(room);
  broadcastLobby();
}

function leaveCurrentRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  socket.leave(roomId);
  socket.data.roomId = null;

  if (!room) return;
  room.players = room.players.filter((p) => p.socketId !== socket.id);
  io.to(roomId).emit("webrtc:peer_left", { peerSocketId: socket.id });

  if (room.players.length === 0) {
    rooms.delete(roomId);
  } else {
    if (room.hostId === socket.id) {
      room.hostId = room.players[0].socketId;
      room.hostName = room.players[0].username;
    }
    room.turnIndex = room.turnIndex % room.players.length;
    emitRoomState(room);
  }
  broadcastLobby();
}

mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => {
    server.listen(PORT, () => console.log(`TRIO server listening on :${PORT}`));
  })
  .catch((err) => {
    console.error("MongoDB connection error:", err);
    process.exit(1);
  });
