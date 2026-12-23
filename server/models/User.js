// server/models/User.js
const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 20 },
    passwordHash: { type: String, required: true },
    wins: { type: Number, default: 0 },
    gamesPlayed: { type: Number, default: 0 },
    elo: { type: Number, default: 1000 }
  },
  { timestamps: true }
);

module.exports = mongoose.model("User", userSchema);
