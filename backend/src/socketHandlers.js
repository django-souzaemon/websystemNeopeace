// backend/src/socketHandlers.js (AI召喚＆タイマー完全版)
const GameEngine = require('./gameEngine');

const activeTimers = {};

module.exports = (io, socket, rooms) => {
  
  socket.on('join_room', ({ roomId, userName, requestedRole }) => {
    socket.join(roomId);
    if (!rooms[roomId]) rooms[roomId] = new GameEngine();
    const game = rooms[roomId];

    // 🚨 ここが新しい合言葉（ai_mode_〇〇）に反応するスイッチです！
    if (requestedRole && requestedRole.startsWith('ai_mode_')) {
      const selectedLevel = parseInt(requestedRole.replace('ai_mode_', '')) || 1;
      const { role, seat } = game.joinRoom(socket.id, userName, requestedRole);
      
      const cpuPrefix = selectedLevel === 3 ? '上級AI' : (selectedLevel === 2 ? '中級AI' : '初級AI');
      const cpuNames = [`${cpuPrefix}🐾にゃんこ`, `${cpuPrefix}🦴わんこ`, `${cpuPrefix}🐣ぴよこ`];
      
      let cpuIdx = 0;
      while(game.players.length < 4) {
        const cpuSeat = game.players.length;
        game.players.push({
          id: `npc-seat-${cpuSeat}-${Date.now()}`,
          seat: cpuSeat,
          name: cpuNames[cpuIdx++],
          furiten: false,
          isReady: false,
          waitingTiles: [],
          isNpc: true,
          npcLevel: selectedLevel 
        });
      }
      
      game.startGame();
      startServerTurnTimer(io, rooms, roomId, game); 
      broadcastState(io, roomId, game);
      checkAndRunNpcBehavior(io, rooms, roomId, game);
      return;
    }

    const { role, seat } = game.joinRoom(socket.id, userName, requestedRole || 'player');
    console.log(`[${role}] ${userName} が部屋 ${roomId} に入室。`);

    if (game.players.length === 4 && game.status === 'WAITING') {
      game.startGame();
      startServerTurnTimer(io, rooms, roomId, game);
    }
    broadcastState(io, roomId, game);
    checkAndRunNpcBehavior(io, rooms, roomId, game);
  });

  socket.on('cheat_exhaustive_draw', ({ roomId }) => {
    const game = rooms[roomId];
    if (!game) return;
    game.forceExhaustiveDraw();
    checkAndEnforceAutoNextRound(io, rooms, roomId, game);
  });

  socket.on('cheat_win_hand', ({ roomId }) => {
    const game = rooms[roomId];
    if (!game) return;
    const player = game.players.find(p => p.id === socket.id);
    if (!player) return;
    game.forceSetupCheatHand(player.seat);
    checkAndEnforceAutoNextRound(io, rooms, roomId, game);
  });

  socket.on('discard_tile', ({ roomId, tileIndex }) => {
    const game = rooms[roomId];
    if (!game || (game.status !== 'PLAYING' && game.status !== 'PENDING_ACTION')) return;

    const player = game.players.find(p => p.id === socket.id);
    if (!player) return;

    if (game.status === 'PENDING_ACTION') {
      const nextSeat = (game.currentTurn + 4) % 4; 
      if (player.seat === nextSeat) {
        game.pendingActions = [];
        game.status = 'PLAYING';
        game.currentTurn = nextSeat;
      } else {
        return;
      }
    }

    game.processDiscard(game.currentTurn, tileIndex);
    checkAndEnforceAutoNextRound(io, rooms, roomId, game);
  });

  socket.on('take_action', ({ roomId, action }) => {
    const game = rooms[roomId];
    if (!game || (game.status !== 'PLAYING' && game.status !== 'PENDING_ACTION')) return;

    const player = game.players.find(p => p.id === socket.id);
    if (!player) return;

    const exactActionType = typeof action === 'object' ? action.type : action;

    if (exactActionType && exactActionType !== 'SKIP' && exactActionType !== 'PASS') {
      io.to(roomId).emit('action_effect', {
        seat: player.seat,
        actionType: exactActionType,
        playerName: player.name
      });
    }

    game.handleActionResponse(player.seat, action);
    checkAndEnforceAutoNextRound(io, rooms, roomId, game);
  });

  socket.on('next_round', ({ roomId }) => {
    const game = rooms[roomId];
    if (!game || game.status !== 'FINISHED') return;
    game.advanceToNextKyoku();
    startServerTurnTimer(io, rooms, roomId, game);
    broadcastState(io, roomId, game);
    checkAndRunNpcBehavior(io, rooms, roomId, game);
  });

  socket.on('reset_game', ({ roomId }) => {
    if (rooms[roomId]) delete rooms[roomId];
    if (activeTimers[roomId]) {
      clearInterval(activeTimers[roomId]);
      delete activeTimers[roomId];
    }
    io.to(roomId).emit('room_reset_enforced');
  });
};

function checkAndRunNpcBehavior(io, rooms, roomId, game) {
  if (!game || game.status === 'FINISHED' || game.status === 'GAME_OVER' || game.status === 'WAITING') return;

  const isNpcTurn = game.status === 'PLAYING' && game.players.find(p => p.seat === game.currentTurn)?.isNpc;
  const hasNpcAction = game.status === 'PENDING_ACTION' && game.pendingActions.some(a => game.players.find(p => p.seat === a.seat)?.isNpc && a.choice === null);

  if (isNpcTurn || hasNpcAction) {
    setTimeout(() => {
      if (!rooms || !rooms[roomId] || rooms[roomId].status === 'FINISHED' || rooms[roomId].status === 'GAME_OVER') return;
      
      const moved = rooms[roomId].runNpcBehavior();
      if (moved) {
        checkAndEnforceAutoNextRound(io, rooms, roomId, rooms[roomId]);
      }
    }, 500); 
  }
}

function checkAndEnforceAutoNextRound(io, rooms, roomId, game) {
  if (game.status === 'FINISHED') {
    if (activeTimers[roomId]) clearInterval(activeTimers[roomId]);
    if (game.nextRoundTimeout) clearTimeout(game.nextRoundTimeout);

    broadcastState(io, roomId, game);

    game.nextRoundTimeout = setTimeout(() => {
      if (rooms && rooms[roomId] && rooms[roomId].status === 'FINISHED') {
        rooms[roomId].advanceToNextKyoku();
        startServerTurnTimer(io, rooms, roomId, rooms[roomId]);
        broadcastState(io, roomId, rooms[roomId]);
        checkAndRunNpcBehavior(io, rooms, roomId, rooms[roomId]);
      }
    }, 8000); 
  } else {
    startServerTurnTimer(io, rooms, roomId, game);
    broadcastState(io, roomId, game);
    checkAndRunNpcBehavior(io, rooms, roomId, game);
  }
}

function startServerTurnTimer(io, rooms, roomId, game) {
  if (activeTimers[roomId]) clearInterval(activeTimers[roomId]);

  activeTimers[roomId] = setInterval(() => {
    if (game.status === 'FINISHED' || game.status === 'GAME_OVER' || game.status === 'WAITING') {
      clearInterval(activeTimers[roomId]);
      return;
    }

    if (Date.now() >= game.turnExpiryTime) {
      if (game.status === 'PENDING_ACTION') {
        game.pendingActions.forEach(a => {
          if (a.choice === null) game.handleActionResponse(a.seat, 'PASS');
        });
      } else if (game.status === 'PLAYING') {
        const seat = game.currentTurn;
        const lastIndex = game.hands[seat].length - 1;
        game.processDiscard(seat, lastIndex);
      }
      checkAndEnforceAutoNextRound(io, rooms, roomId, game);
    }
  }, 1000);
}

function broadcastState(io, roomId, game) {
  game.players.forEach(p => { if(!p.isNpc) io.to(p.id).emit('game_state', game.getStateForClient(p.id)); });
  game.spectators.forEach(s => { io.to(s.id).emit('game_state', game.getStateForClient(s.id)); });
}