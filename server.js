#!/usr/bin/env node
/**
 * 詩熟能詳・真耶穌教會讚美詩猜歌王 — 零相依即時連線伺服器
 * 只需執行：node server.js
 * 支援：
 *  - 📺 主持模式（大螢幕放歌，同靈用手機掃 QR Code 連線搶答）
 *  - 📱 線上對戰（各自手機同步倒數聽同一首、搶答計分）
 *  - 零 npm 相依套件，使用 Node.js 內建 http + SSE 即時推播，可部署至本機 Wi-Fi、Render、Railway、Zeabur、Fly.io
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const ROOT_DIR = __dirname;
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours idle cleanup

const rooms = new Map(); // code -> Room

function randomId(len = 8) {
  return crypto.randomBytes(len).toString('hex');
}

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(code)) return code;
  }
  return String(Math.floor(1000 + Math.random() * 9000));
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) addrs.push(net.address);
    }
  }
  return addrs;
}

function sanitizeRoomForClient(room, viewerPlayerId) {
  const q = room.currentQuestion;
  const isRevealed = room.phase === 'reveal' || room.phase === 'finished';
  const playersArr = Array.from(room.players.values()).map(p => ({
    id: p.id,
    name: p.name,
    isHost: p.id === room.hostId,
    connected: p.connected,
    score: p.score,
    correct: p.correct,
    streak: p.streak,
    totalTimeMs: p.totalTimeMs,
    answered: q ? !!q.answers[p.id] : false,
    lastResult: isRevealed && q && q.answers[p.id] ? {
      isCorrect: q.answers[p.id].isCorrect,
      points: q.answers[p.id].points,
      fastest: q.fastestPlayerId === p.id,
      timeSec: +(q.answers[p.id].timeMs / 1000).toFixed(1)
    } : null
  }));
  playersArr.sort((a, b) => b.score - a.score || b.correct - a.correct || a.totalTimeMs - b.totalTimeMs);

  let safeQ = null;
  if (q) {
    const myAns = viewerPlayerId ? q.answers[viewerPlayerId] : null;
    safeQ = {
      index: room.index,
      total: room.queue.length,
      isFinal: room.index === room.queue.length - 1,
      section: q.section,
      offsetSec: q.offsetSec,
      curDuration: q.curDuration,
      extendCount: q.extendCount,
      playNonce: q.playNonce,
      playFull: q.playFull,
      startedAt: q.startedAt,
      timeLimit: room.settings.timeLimit,
      options: q.options,
      answeredCount: Object.keys(q.answers).length,
      eligibleCount: getEligibleAnswerers(room).length,
      myAnswer: myAns ? {
        choiceId: myAns.choiceId,
        submitted: true,
        isCorrect: isRevealed ? myAns.isCorrect : null,
        points: isRevealed ? myAns.points : null
      } : null,
      // Only send target hymn ID/data during online playback (audio needs hymnId) or after reveal
      // In 'host' mode, players don't play audio so we hide hymnId until reveal!
      hymnId: (room.settings.battleType === 'online' || viewerPlayerId === room.hostId || isRevealed) ? q.hymn.id : null,
      revealedHymn: isRevealed ? q.hymn : null
    };
  }

  return {
    code: room.code,
    customName: room.customName,
    hostId: room.hostId,
    phase: room.phase, // lobby | countdown | playing | reveal | finished
    countdownEndAt: room.countdownEndAt,
    settings: room.settings,
    players: playersArr,
    question: safeQ,
    history: isRevealed ? room.history : room.history.slice(0, room.index),
    serverNow: Date.now()
  };
}

function getEligibleAnswerers(room) {
  return Array.from(room.players.values()).filter(p => {
    if (!p.connected) return false;
    if (p.id === room.hostId && room.settings.battleType === 'host' && !room.settings.hostPlays) return false;
    return true;
  });
}

function broadcastRoom(room) {
  room.updatedAt = Date.now();
  for (const client of room.clients) {
    try {
      const payload = sanitizeRoomForClient(room, client.playerId);
      client.res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  }
}

function clearRoomTimers(room) {
  if (room.countdownTimer) { clearTimeout(room.countdownTimer); room.countdownTimer = null; }
  if (room.roundTimer) { clearTimeout(room.roundTimer); room.roundTimer = null; }
}

function finishRound(room) {
  if (!room.currentQuestion || room.phase !== 'playing') return;
  clearRoomTimers(room);
  const q = room.currentQuestion;

  // Determine fastest correct answer (+200 bonus)
  let fastestId = null;
  let fastestMs = Infinity;
  for (const [pid, ans] of Object.entries(q.answers)) {
    if (ans.isCorrect && ans.timeMs < fastestMs) {
      fastestMs = ans.timeMs;
      fastestId = pid;
    }
  }
  q.fastestPlayerId = fastestId;

  // Compute and apply scores for all eligible players
  const isFinal = room.index === room.queue.length - 1;
  for (const p of room.players.values()) {
    const ans = q.answers[p.id];
    const isHostSpectator = p.id === room.hostId && room.settings.battleType === 'host' && !room.settings.hostPlays;
    if (isHostSpectator) continue;

    if (ans && ans.isCorrect) {
      p.correct++;
      p.streak++;
      p.totalTimeMs += ans.timeMs;
      const limitMs = (room.settings.timeLimit > 0 ? room.settings.timeLimit : 25) * 1000;
      const speedRatio = Math.max(0, Math.min(1, 1 - ans.timeMs / limitMs));
      let pts = 500 + Math.round(500 * speedRatio);
      if (ans.extendAtAnswer === 1) pts = Math.round(pts * 0.6);
      else if (ans.extendAtAnswer >= 2) pts = Math.round(pts * 0.35);
      // Streak bonus: +100 from 2nd, up to +300
      if (p.streak >= 2) pts += Math.min(300, (p.streak - 1) * 100);
      // Fastest correct bonus: +200
      if (p.id === fastestId) pts += 200;
      // Typing mode bonus
      if (room.settings.answerMode === 'typing') pts = Math.round(pts * 1.4);
      // Final question double!
      if (isFinal) pts *= 2;
      ans.points = pts;
      p.score += pts;
    } else if (ans && !ans.isCorrect) {
      p.streak = 0;
      if (room.settings.difficulty === 'hell') {
        ans.points = -200;
        p.score = Math.max(0, p.score - 200);
      } else {
        ans.points = 0;
      }
    } else {
      // Unanswered -> streak resets, no hell penalty
      p.streak = 0;
    }
  }

  const winners = Object.entries(q.answers)
    .filter(([, a]) => a.isCorrect)
    .map(([pid]) => room.players.get(pid)?.name || '')
    .filter(Boolean);

  room.history.push({
    hymn: q.hymn,
    correctNames: winners,
    fastestName: fastestId ? (room.players.get(fastestId)?.name || '') : ''
  });

  room.phase = 'reveal';
  broadcastRoom(room);
}

function startRoundWithCountdown(room) {
  clearRoomTimers(room);
  const item = room.queue[room.index];
  if (!item) {
    room.phase = 'finished';
    broadcastRoom(room);
    return;
  }
  room.phase = 'countdown';
  room.countdownEndAt = Date.now() + 3000;
  room.currentQuestion = {
    hymn: item.hymn,
    section: item.section,
    offsetSec: item.offsetSec,
    curDuration: item.clipSec,
    baseClip: item.clipSec,
    extendCount: 0,
    playNonce: 0,
    playFull: false,
    options: item.options,
    startedAt: 0,
    answers: {},
    fastestPlayerId: null
  };
  broadcastRoom(room);

  room.countdownTimer = setTimeout(() => {
    if (!rooms.has(room.code) || room.phase !== 'countdown') return;
    room.phase = 'playing';
    room.currentQuestion.startedAt = Date.now();
    room.currentQuestion.playNonce++;
    broadcastRoom(room);

    if (room.settings.timeLimit > 0) {
      room.roundTimer = setTimeout(() => {
        finishRound(room);
      }, room.settings.timeLimit * 1000 + 250);
    }
  }, 3000);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 2 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

function findRoomByCodeOrName(input) {
  const key = String(input || '').trim().toUpperCase();
  if (rooms.has(key)) return rooms.get(key);
  const rawLower = String(input || '').trim().toLowerCase();
  for (const r of rooms.values()) {
    if (r.customName && r.customName.toLowerCase() === rawLower) return r;
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  // Server info (LAN IPs + active room count)
  if (req.method === 'GET' && pathname === '/api/info') {
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      lanIps: getLanAddresses(),
      activeRooms: rooms.size
    });
  }

  // Create Room
  if (req.method === 'POST' && pathname === '/api/rooms') {
    try {
      const body = await readJsonBody(req);
      const hostName = String(body.nickname || '主持人').trim().slice(0, 16) || '主持人';
      const customName = String(body.customName || '').trim().slice(0, 20);
      const code = genRoomCode();
      const hostId = randomId(6);
      const room = {
        code,
        customName,
        hostId,
        phase: 'lobby',
        countdownEndAt: 0,
        settings: Object.assign({
          battleType: 'host', // host | online
          hostPlays: false,
          count: 10,
          answerMode: 'choice', // choice | typing | number
          choiceCount: 6,
          difficulty: 'normal',
          clipMode: 'random',
          timeLimit: 20,
          hideNum: false
        }, body.settings || {}),
        queue: Array.isArray(body.queue) ? body.queue : [],
        index: 0,
        currentQuestion: null,
        history: [],
        players: new Map(),
        clients: new Set(),
        countdownTimer: null,
        roundTimer: null,
        hostTransferTimer: null,
        updatedAt: Date.now()
      };
      room.players.set(hostId, { id: hostId, name: hostName, connected: true, score: 0, correct: 0, streak: 0, totalTimeMs: 0, joinedAt: Date.now() });
      rooms.set(code, room);
      return sendJson(res, 200, { ok: true, code, playerId: hostId, state: sanitizeRoomForClient(room, hostId) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // Match /api/rooms/:code/...
  const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/([^/]+))?$/);
  if (roomMatch) {
    const codeParam = decodeURIComponent(roomMatch[1]);
    const action = roomMatch[2] || '';
    const room = findRoomByCodeOrName(codeParam);
    if (!room) return sendJson(res, 404, { ok: false, error: '找不到此房間，請確認 4 碼房號或房間名稱！' });

    // SSE Event Stream
    if (req.method === 'GET' && action === 'events') {
      const playerId = urlObj.searchParams.get('playerId') || '';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
      });
      const client = { res, playerId };
      room.clients.add(client);
      const player = room.players.get(playerId);
      if (player) {
        player.connected = true;
        if (playerId === room.hostId && room.hostTransferTimer) {
          clearTimeout(room.hostTransferTimer);
          room.hostTransferTimer = null;
        }
      }
      // Send initial snapshot immediately
      res.write(`event: state\ndata: ${JSON.stringify(sanitizeRoomForClient(room, playerId))}\n\n`);
      broadcastRoom(room);

      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) {}
      }, 15000);

      req.on('close', () => {
        clearInterval(keepAlive);
        room.clients.delete(client);
        const stillConnected = Array.from(room.clients).some(c => c.playerId === playerId);
        if (player && !stillConnected) {
          player.connected = false;
          // Auto-transfer host after 20 seconds if host drops
          if (playerId === room.hostId && !room.hostTransferTimer) {
            room.hostTransferTimer = setTimeout(() => {
              const nextHost = Array.from(room.players.values())
                .filter(p => p.connected && p.id !== room.hostId)
                .sort((a, b) => a.joinedAt - b.joinedAt)[0];
              if (nextHost) {
                room.hostId = nextHost.id;
                broadcastRoom(room);
              }
              room.hostTransferTimer = null;
            }, 20000);
          }
          broadcastRoom(room);
        }
      });
      return;
    }

    // Join Room
    if (req.method === 'POST' && action === 'join') {
      const body = await readJsonBody(req);
      const nickname = String(body.nickname || '').trim().slice(0, 16);
      if (!nickname) return sendJson(res, 400, { ok: false, error: '請輸入你的暱稱' });
      // Allow rejoining by existing playerId
      if (body.playerId && room.players.has(body.playerId)) {
        const p = room.players.get(body.playerId);
        p.connected = true;
        p.name = nickname;
        broadcastRoom(room);
        return sendJson(res, 200, { ok: true, code: room.code, playerId: p.id, state: sanitizeRoomForClient(room, p.id) });
      }
      if (room.players.size >= 40) return sendJson(res, 400, { ok: false, error: '房間人數已達上限（40 人）' });
      const playerId = randomId(6);
      room.players.set(playerId, { id: playerId, name: nickname, connected: true, score: 0, correct: 0, streak: 0, totalTimeMs: 0, joinedAt: Date.now() });
      broadcastRoom(room);
      return sendJson(res, 200, { ok: true, code: room.code, playerId, state: sanitizeRoomForClient(room, playerId) });
    }

    // Update Settings (Host only, in lobby)
    if (req.method === 'POST' && action === 'settings') {
      const body = await readJsonBody(req);
      if (body.playerId !== room.hostId) return sendJson(res, 403, { ok: false, error: '只有房主可以調整設定' });
      if (body.settings) Object.assign(room.settings, body.settings);
      if (Array.isArray(body.queue) && body.queue.length > 0) room.queue = body.queue;
      broadcastRoom(room);
      return sendJson(res, 200, { ok: true });
    }

    // Start Game (Host only)
    if (req.method === 'POST' && action === 'start') {
      const body = await readJsonBody(req);
      if (body.playerId !== room.hostId) return sendJson(res, 403, { ok: false, error: '只有房主可以開始對戰' });
      if (Array.isArray(body.queue) && body.queue.length > 0) room.queue = body.queue;
      if (room.queue.length === 0) return sendJson(res, 400, { ok: false, error: '沒有可用的讚美詩題目' });
      room.index = 0;
      room.history = [];
      for (const p of room.players.values()) {
        p.score = 0; p.correct = 0; p.streak = 0; p.totalTimeMs = 0;
      }
      startRoundWithCountdown(room);
      return sendJson(res, 200, { ok: true });
    }

    // Host Controls during game (replay / extend / reveal / next / restart)
    if (req.method === 'POST' && action === 'control') {
      const body = await readJsonBody(req);
      if (body.playerId !== room.hostId) return sendJson(res, 403, { ok: false, error: '只有房主可以操作控制項' });
      const cmd = body.cmd;
      if (cmd === 'replay' && room.currentQuestion) {
        room.currentQuestion.playFull = !!body.full;
        room.currentQuestion.playNonce++;
        broadcastRoom(room);
      } else if (cmd === 'extend' && room.currentQuestion && room.phase === 'playing') {
        if (room.currentQuestion.extendCount < 2) room.currentQuestion.extendCount++;
        const base = room.currentQuestion.baseClip || 3;
        room.currentQuestion.curDuration = room.currentQuestion.extendCount === 1 ? Math.max(base * 2, 6.5) : 11;
        room.currentQuestion.playFull = false;
        room.currentQuestion.playNonce++;
        broadcastRoom(room);
      } else if (cmd === 'reveal' && room.phase === 'playing') {
        finishRound(room);
      } else if (cmd === 'next' && room.phase === 'reveal') {
        if (room.index + 1 >= room.queue.length) {
          room.phase = 'finished';
          broadcastRoom(room);
        } else {
          room.index++;
          startRoundWithCountdown(room);
        }
      } else if (cmd === 'lobby') {
        clearRoomTimers(room);
        room.phase = 'lobby';
        room.currentQuestion = null;
        broadcastRoom(room);
      }
      return sendJson(res, 200, { ok: true });
    }

    // Player Submit Answer
    if (req.method === 'POST' && action === 'answer') {
      const body = await readJsonBody(req);
      const player = room.players.get(body.playerId);
      if (!player) return sendJson(res, 403, { ok: false, error: '玩家不在此房間' });
      if (room.phase !== 'playing' || !room.currentQuestion) return sendJson(res, 400, { ok: false, error: '目前非作答階段' });
      const q = room.currentQuestion;
      if (q.answers[player.id]) return sendJson(res, 200, { ok: true, already: true });

      const timeMs = Math.max(150, Date.now() - q.startedAt);
      const isCorrect = body.fromTyping ? (body.typedOk === true) : (Number(body.choiceId) === Number(q.hymn.id));
      q.answers[player.id] = {
        choiceId: body.choiceId,
        isCorrect,
        timeMs,
        extendAtAnswer: q.extendCount,
        points: 0
      };

      const eligible = getEligibleAnswerers(room);
      const allAnswered = eligible.length > 0 && eligible.every(p => !!q.answers[p.id]);
      if (allAnswered) {
        finishRound(room);
      } else {
        broadcastRoom(room);
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: '未知操作' });
  }

  // Static files
  let relPath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(path.join(ROOT_DIR, relPath));
  if (!safePath.startsWith(ROOT_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(safePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(safePath).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml'
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

// Idle room cleanup every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (room.clients.size === 0 && now - room.updatedAt > ROOM_TTL_MS) {
      clearRoomTimers(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLanAddresses();
  console.log('\n🎵 詩熟能詳・真耶穌教會讚美詩猜歌王 — 多人連線伺服器已啟動！');
  console.log(`   本機開啟：http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`   區網連線（手機掃碼／同 Wi-Fi）：http://${ip}:${PORT}`));
  console.log('   按 Ctrl+C 停止伺服器\n');
});
