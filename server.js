const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Автоматический порт для Glitch / любого хостинга:
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

// Надежная загрузка вопросов с защитой от сбоев
let questionsData = [];
try {
  const filePath = path.join(__dirname, 'questions.json');
  if (fs.existsSync(filePath)) {
    const rawData = fs.readFileSync(filePath, 'utf-8');
    questionsData = JSON.parse(rawData);
    console.log(`✅ Успешно загружено тем: ${questionsData.length}`);
  } else {
    console.error("❌ Файл questions.json не найден!");
  }
} catch (e) {
  console.error("❌ ОШИБКА В questions.json (проверьте запятые/скобки):", e.message);
  // Запасной вопрос, чтобы табло никогда не было пустым
  questionsData = [
    {
      "category": "Тестовый раунд",
      "questions": [
        { "price": 100, "question": "Ошибка в questions.json! Проверьте файл.", "answer": "Ок", "comment": "" }
      ]
    }
  ];
}

// === УМНАЯ ИИ-ПРОВЕРКА ОТВЕТОВ ===
const stopWords = new Set([
  'это', 'вот', 'как', 'так', 'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со',
  'а', 'то', 'она', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по',
  'только', 'ее', 'мне', 'от', 'о', 'из', 'для', 'называется', 'ответ', 'будет'
]);

function normalize(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\([^)]*\)/g, '')
    .replace(/[^а-яa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stemRussian(word) {
  if (word.length <= 3) return word;
  return word.replace(/(ами|ями|ого|его|ому|ему|ими|ыми|ешь|ете|ать|ять|ить|уть|ая|яя|ое|ее|ые|ие|ой|ей|ий|ый|ую|юю|ом|ем|ам|ям|ах|ях|ов|ев|а|я|о|е|ы|и|у|ю|ь)$/, '');
}

function levenshtein(a, b) {
  const matrix = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }
  return matrix[a.length][b.length];
}

function isWordSimilar(w1, w2) {
  if (w1 === w2) return true;
  const s1 = stemRussian(w1);
  const s2 = stemRussian(w2);
  if (s1.length >= 3 && s1 === s2) return true;
  const maxLen = Math.max(w1.length, w2.length);
  const maxDist = maxLen >= 6 ? 2 : (maxLen >= 4 ? 1 : 0);
  if (levenshtein(w1, w2) <= maxDist) return true;
  if (s1.length >= 4 && s2.length >= 4 && levenshtein(s1, s2) <= 1) return true;
  return false;
}

function checkAnswerSmart(userRaw, correctRaw) {
  if (!userRaw || !userRaw.trim()) return false;
  const variants = String(correctRaw).split(/[\/|]/);
  const normUser = normalize(userRaw);
  if (!normUser) return false;

  for (const variant of variants) {
    const normCorrect = normalize(variant);
    if (!normCorrect) continue;
    if (normUser === normCorrect) return true;

    let uWords = normUser.split(' ').filter(w => w && !stopWords.has(w));
    let cWords = normCorrect.split(' ').filter(w => w && !stopWords.has(w));

    if (!uWords.length) uWords = normUser.split(' ');
    if (!cWords.length) cWords = normCorrect.split(' ');

    let matched = 0;
    for (const cw of cWords) {
      if (uWords.some(uw => isWordSimilar(uw, cw))) {
        matched++;
      }
    }

    if (cWords.length <= 2 && matched === cWords.length) return true;
    if (cWords.length >= 3 && (matched / cWords.length) >= 0.6) return true;
  }
  return false;
}

// === СОСТОЯНИЕ ИГРЫ ===
let gameState = {
  players: {},
  currentQuestion: null,
  buzzerLocked: true,
  buzzerWinnerId: null,
  failedPlayers: [],
  lastWrongAttempt: null
};

io.on('connection', (socket) => {
  socket.on('getHostData', () => {
    socket.emit('initHost', {
      questions: questionsData,
      players: gameState.players
    });
  });

  socket.on('joinGame', (name) => {
    const cleanName = String(name || 'Гость').trim() || 'Гость';
    gameState.players[socket.id] = { id: socket.id, name: cleanName, score: 0 };
    io.emit('updatePlayers', gameState.players);
    socket.emit('joinedSuccess', gameState.players[socket.id]);

    if (gameState.currentQuestion && !gameState.buzzerLocked) {
      socket.emit('questionOpened', gameState.currentQuestion);
    }
  });

  socket.on('openQuestion', (q) => {
    gameState.currentQuestion = q;
    gameState.buzzerLocked = false;
    gameState.buzzerWinnerId = null;
    gameState.failedPlayers = [];
    gameState.lastWrongAttempt = null;
    io.emit('questionOpened', q);
  });

  socket.on('pressBuzzer', () => {
    const player = gameState.players[socket.id];
    if (!player || gameState.buzzerLocked || !gameState.currentQuestion) return;
    if (gameState.failedPlayers.includes(socket.id)) return;

    gameState.buzzerLocked = true;
    gameState.buzzerWinnerId = socket.id;

    io.emit('buzzerWon', player);
    socket.emit('showAnswerInput', { price: gameState.currentQuestion.price });
  });

  socket.on('submitAnswer', (userText) => {
    if (socket.id !== gameState.buzzerWinnerId || !gameState.currentQuestion) return;
    const player = gameState.players[socket.id];
    if (!player) return;

    const q = gameState.currentQuestion;
    const points = Number(q.price) || 100;
    const isCorrect = checkAnswerSmart(userText, q.answer);

    io.emit('aiChecking', { playerName: player.name, userText });

    setTimeout(() => {
      if (isCorrect) {
        player.score += points;
        gameState.lastWrongAttempt = null;
      } else {
        player.score -= points;
        gameState.failedPlayers.push(socket.id);
        gameState.lastWrongAttempt = { playerId: socket.id, points };
      }

      io.emit('updatePlayers', gameState.players);

      io.emit('answerEvaluated', {
        playerId: socket.id,
        playerName: player.name,
        userText,
        isCorrect,
        points,
        correctAnswer: q.answer,
        comment: q.comment || '',
        failedPlayers: gameState.failedPlayers
      });

      if (!isCorrect) {
        gameState.buzzerLocked = false;
        gameState.buzzerWinnerId = null;
      }
    }, 1200);
  });

  socket.on('overrideCorrect', () => {
    if (!gameState.lastWrongAttempt || !gameState.currentQuestion) return;
    const { playerId, points } = gameState.lastWrongAttempt;
    const player = gameState.players[playerId];
    if (player) {
      player.score += points * 2;
      gameState.lastWrongAttempt = null;
      gameState.buzzerLocked = true;
      io.emit('updatePlayers', gameState.players);
      io.emit('overrideSuccess', {
        playerName: player.name,
        points,
        correctAnswer: gameState.currentQuestion.answer,
        comment: gameState.currentQuestion.comment || ''
      });
    }
  });

  socket.on('closeQuestion', () => {
    gameState.currentQuestion = null;
    gameState.buzzerLocked = true;
    gameState.buzzerWinnerId = null;
    gameState.failedPlayers = [];
    gameState.lastWrongAttempt = null;
    io.emit('questionClosed');
  });

  socket.on('disconnect', () => {
    if (gameState.players[socket.id]) {
      if (gameState.buzzerWinnerId === socket.id && gameState.currentQuestion) {
        gameState.buzzerLocked = false;
        gameState.buzzerWinnerId = null;
        io.emit('buzzerReset', gameState.failedPlayers);
      }
      delete gameState.players[socket.id];
      io.emit('updatePlayers', gameState.players);
    }
  });
});

// Слушаем системный порт
server.listen(PORT, () => {
  console.log(`🎄 Сервер успешно запущен на порту ${PORT}!`);
});