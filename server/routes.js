// server/routes/auth.js
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || "change-me-in-env";

function signToken(user) {
  return jwt.sign({ id: user._id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
}

router.post("/signup", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password || String(password).length < 6) {
      return res.status(400).json({ error: "Username and 6+ char password required." });
    }
    const cleanName = String(username).trim();
    const exists = await User.findOne({ username: new RegExp(`^${escapeRegex(cleanName)}$`, "i") });
    if (exists) return res.status(409).json({ error: "Username already taken." });

    const passwordHash = await bcrypt.hash(String(password), 10);
    const user = await User.create({ username: cleanName, passwordHash });
    return res.status(201).json({
      token: signToken(user),
      user: { username: user.username, wins: user.wins, gamesPlayed: user.gamesPlayed, elo: user.elo }
    });
  } catch (err) {
    return res.status(500).json({ error: "Signup failed." });
  }
});

router.post("/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const user = await User.findOne({ username: new RegExp(`^${escapeRegex(String(username || "").trim())}$`, "i") });
    if (!user) return res.status(401).json({ error: "Invalid credentials." });

    const ok = await bcrypt.compare(String(password || ""), user.passwordHash);
    if (!ok) return res.status(401).json({ error: "Invalid credentials." });

    return res.json({
      token: signToken(user),
      user: { username: user.username, wins: user.wins, gamesPlayed: user.gamesPlayed, elo: user.elo }
    });
  } catch (err) {
    return res.status(500).json({ error: "Login failed." });
  }
});

router.get("/leaderboard", async (_req, res) => {
  try {
    const top = await User.find({}, "username wins gamesPlayed elo")
      .sort({ elo: -1, wins: -1 })
      .limit(50)
      .lean();
    return res.json({ leaderboard: top });
  } catch (err) {
    return res.status(500).json({ error: "Leaderboard unavailable." });
  }
});

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = router;
