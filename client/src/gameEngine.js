import { createElapsedClock, createPausableClock, splitFeverElapsed } from './engine/elapsedClock.js';
import { formatWeekRange } from './rankingDates.js';
import { safeStorage } from './safeStorage.js';
import { bindDragInput } from './ui/dragInput.js';
import {
  BOARD_SIZE,
  MAX_TIME,
  TILE_NUMBER_MIN,
  TILE_NUMBER_MAX,
  STAR_SPAWN_RATE,
  STAR_REQUIRED,
  STAR_TIME_DURATION,
  STAR_TIME_EXTENSION,
  STAR_TIME_MAX,
  STAR_SCORE_MULTIPLIER,
  MAX_ROOM_PLAYERS,
  FEVER_TRIGGER_MIN_LENGTH,
  SUPER_FEVER_TRIGGER_MIN_LENGTH,
  SUPER_FEVER_LAUNCH_AT_MS,
  FEVER_DURATION_MS,
  SUPER_FEVER_DURATION_MS,
  PRE_LAUNCH_FEVER_DURATION_MS,
  PRE_LAUNCH_FEVER_TIME_BONUS_RATE,
  FEVER_ROLLBACK_MS,
  FEVER_SCORE_MULTIPLIER,
  SUPER_FEVER_SCORE_MULTIPLIER,
  FEVER_TIME_BONUS_RATE,
  FEVER_TYPES,
  SUPER_FEVER_TYPES,
  BIG_NUMBER_TILE_MIN,
  BIG_NUMBER_TILE_MAX,
  HYPER_PANG_SCORE_THRESHOLD,
  HYPER_PANG_TILE_MAX,
  HYPER_PANG_TIME_BONUS_S,
  LAST_SPURT_LAUNCH_AT_MS,
  LAST_SPURT_THRESHOLD_S,
  LAST_SPURT_SCORE_MULTIPLIER,
  CROSS_PANG_POINTS_PER_TILE,
  CROSS_PANG_TIME_BONUS_S,
  FULL_PANG_TIME_BONUS_S,
  CROSS_PANG_LABEL,
  FULL_PANG_LABEL,
  PANG_BURST_MS,
  PANG_BURST_STAGGER_MS,
  PANG_BURST_SETTLE_MS,
  PANG_BURST_LEAD_IN_MS,
  GAME_NOTICE_DURATION_MS,
  TIMEOUT_GRACE_MS,
  RECENT_SEQUENCE_LIMIT,
  REPEATED_PATH_SCORE_MULTIPLIER,
  REPEATED_PATTERN_SCORE_MULTIPLIER,
  REPEATED_PATH_TIME_MULTIPLIER,
  REPEATED_PATTERN_TIME_MULTIPLIER
} from './gameConstants.js';
import { createSocketClient, getSavedMultiplayerRoom } from './socketClient.js';
import { createGameSession, fetchLeaderboard, fetchYesterdayTop, submitScore } from './scoreClient.js';
import { renderGlobalLeaderboard, renderLeaderboard } from './ui.js';
import { playSound } from './sfxManager.js';
import { pauseMenuBgm, resumeMenuBgm } from './menuBgm.js';
import {
  createTilePool,
  createNormalTile,
  createFeverTile,
  getDisplayValue as getTileDisplayValue
} from './engine/tiles.js';
import { createBoard, collapseAndRefill, isNeighbor } from './engine/board.js';
import { createNegativeFeverValues, rollNegativeFeverValue } from './engine/negativeFever.js';
import { classifyChain, getTimeBonus } from './engine/sequence.js';
import { getChainTier, getCrossCells } from './engine/chainTier.js';
import {
  computePoints,
  getPathSignature,
  getValueSignature,
  classifyRepeat,
  pushHistory
} from './engine/scoring.js';
import { createBoardView } from './ui/boardView.js';
import { createDragController } from './ui/dragController.js';
import { createHud } from './ui/hud.js';
import { createStarTime, withStar } from './engine/starTime.js';
import { createStarTimeView } from './ui/starTimeView.js';

export function initGameApp() {
  // ----------------------------------------------------
  // 게임 엔진 상태 데이터
  // ----------------------------------------------------

  const normalTilePool = createTilePool({ min: TILE_NUMBER_MIN, max: TILE_NUMBER_MAX });
  const hyperTilePool = createTilePool({ min: TILE_NUMBER_MIN, max: HYPER_PANG_TILE_MAX });
  const bigNumberTilePool = createTilePool({ min: BIG_NUMBER_TILE_MIN, max: BIG_NUMBER_TILE_MAX });

  function getCurrentTilePool() {
    return hyperPangActive ? hyperTilePool : normalTilePool;
  }

  function getCurrentTileMax() {
    return getCurrentTilePool().max;
  }

  // 빅넘버 피버 발동 즉시 보드의 일반 타일 일부를 10~19로 교체
  function seedBigNumberTiles(count = 12) {
    const candidates = [];
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        if (boardData[r][c]?.type === 'normal') {
          candidates.push({ r, c });
        }
      }
    }

    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }

    candidates.slice(0, count).forEach(({ r, c }) => {
      boardData[r][c] = { ...createNormalTile(bigNumberTilePool), isStar: !!boardData[r][c].isStar };
    });
  }

  function createNormalTileData() {
    // 빅넘버 슈퍼피버 중에는 새 타일이 10~19 원본 숫자로 등장
    const useBigNumber = fever.active && fever.type === 'bigNumber';
    const tile = withStar(createNormalTile(useBigNumber ? bigNumberTilePool : getCurrentTilePool()), STAR_SPAWN_RATE);
    if (fever.negativeValues) fever.negativeValues.set(tile, rollNegativeFeverValue(tile.baseValue));
    return tile;
  }

  // 개발 모드에서 ?feverTest=1 을 붙이면 적용 시각 전에도 이벤트를 미리 체험 가능
  const isFeverTestMode = import.meta.env.DEV
    && new URLSearchParams(window.location.search).has('feverTest');

  function isSuperFeverLive() {
    return isFeverTestMode || Date.now() >= SUPER_FEVER_LAUNCH_AT_MS;
  }

  function isLastSpurtLive() {
    return isFeverTestMode || Date.now() >= LAST_SPURT_LAUNCH_AT_MS;
  }

  function getNormalFeverDurationMs() {
    return isSuperFeverLive() ? FEVER_DURATION_MS : PRE_LAUNCH_FEVER_DURATION_MS;
  }

  function getFeverTimeBonusRate() {
    return isSuperFeverLive() ? FEVER_TIME_BONUS_RATE : PRE_LAUNCH_FEVER_TIME_BONUS_RATE;
  }

  function createFeverTileData(tier = 'normal') {
    return createFeverTile({
      tier,
      feverTypes: tier === 'super' ? SUPER_FEVER_TYPES : FEVER_TYPES,
      pool: getCurrentTilePool()
    });
  }

  function getDisplayValue(tileData) {
    return getTileDisplayValue(tileData, fever);
  }

  function hasFeverTile() {
    return boardData.some(row => row.some(tileData => tileData?.type === 'fever'));
  }

  function renderBoard() {
    boardView.renderAll(boardData);
  }

  let boardData = [];
  let selectedTiles = [];
  let isDragging = false;
  let isGameOver = false;
  let isGameActive = false;

  let score = 0;
  let bestScore = (Number.parseInt(safeStorage.getItem('seq_pang_best'), 10) || 0);
  let combo = 0;
  let maxCombo = 0;
  let timeLeft = MAX_TIME;
  let comboTimeLeft = 5.0; // 콤보 제한 시간 (5초) 추적 변수
  let gameTimer = null;
  const playClock = createPausableClock(() => performance.now());
  const timerClock = createElapsedClock(playClock.now);
  let pangRefillTimer = null;
  function setPangTimePaused(paused) {
    clearTimeout(pangRefillTimer);
    pangRefillTimer = null;
    playClock.setPaused(paused);
    timerContainer.classList.toggle('pang-paused', paused);
  }
  let starComboPausedUntil = 0;
  function syncTimerRunning() {
    timerClock.setRunning(isGameActive && !isGameOver && !hyperPangPaused
      && !timeoutGraceActive);
  }
  let scoreSubmission = null;
  let currentGameSession = null;
  let singleSessionStartedAt = 0;
  let pendingFeverSpawn = null; // null | 'normal' | 'super'
  let recentSuccessfulSequences = [];
  let clearCount = 0;
  let feverClearCount = 0;
  let repeatedPathCount = 0;
  let repeatedValuePatternCount = 0;
  let crossPangCount = 0;
  let fullPangCount = 0;
  let maxChainLength = 0;
  let lastSpurtEngaged = false; // 라스트팡은 한 번 발동하면 그 판이 끝날 때까지 유지
  let yesterdayTop = null;
  let beatYesterdayAnnounced = false;
  let hyperPangTriggered = false;
  let hyperPangActive = false;
  let hyperPangPaused = false;
  let pangCinematicActive = false; // 크로스팡·풀보드팡 필살기 연출 중 모든 게임 시간 정지
  const pendingNormalRefills = new Map();
  let gameOverAfterPang = false; // 0초 유예에서 팡 성공 시 연출 완료 뒤 게임오버
  let timeoutGraceActive = false; // 0초 도달 시 드래그 유예 상태
  let timeoutGraceTimer = null;
  const starTime = createStarTime({
    required: STAR_REQUIRED,
    duration: STAR_TIME_DURATION,
    extension: STAR_TIME_EXTENSION,
    max: STAR_TIME_MAX
  });
  const fever = {
    active: false,
    ending: false,
    tier: 'normal',
    type: null,
    amount: 0,
    label: '',
    negativeValues: null,
    scoreMultiplier: FEVER_SCORE_MULTIPLIER,
    durationMs: FEVER_DURATION_MS,
    timeLeftMs: 0,
    timer: null,
    rollbackTimer: null
  };

  // DOM 캐싱
  const boardElement = document.getElementById('board');
  const boardWrapper = document.getElementById('board-wrapper');
  const gameContainer = document.querySelector('.game-container');
  const timerContainer = document.getElementById('timer-container');
  const timerBar = document.getElementById('timer-bar');
  const timerText = document.getElementById('timer-text');
  const feverPanel = document.getElementById('fever-panel');
  const feverTimerFill = document.getElementById('fever-timer-fill');
  const feverTimerText = document.getElementById('fever-timer-text');

  const scoreVal = document.getElementById('score-val');
  const bestScoreVal = document.getElementById('best-score-val');
  const comboVal = document.getElementById('combo-val');
  const comboBadge = document.getElementById('combo-badge');
  const dragLine = document.getElementById('drag-line');
  const dragLineGlow = document.getElementById('drag-line-glow');
  const scoreLabel = document.getElementById('score-label');

  const welcomeOverlay = document.getElementById('welcome-overlay');
  const btnSingleStart = document.getElementById('btn-single-start');
  const btnMultiLobby = document.getElementById('btn-multi-lobby');
  const playerNicknameInput = document.getElementById('player-nickname');
  const multiLobbyCard = document.getElementById('multi-lobby-card');
  const modeSelection = document.getElementById('mode-selection');
  const btnLobbyBack = document.getElementById('btn-lobby-back');
  const btnJoinRoom = document.getElementById('btn-join-room');
  const lobbyNicknameInput = document.getElementById('lobby-nickname');
  const lobbyRoomIdInput = document.getElementById('lobby-room-id');
  const leaderboardPanel = document.getElementById('leaderboard-panel');
  const leaderboardList = document.getElementById('leaderboard-list');
  const roomBadge = document.getElementById('room-badge');

  const lobbyOverlay = document.getElementById('lobby-overlay');
  const lobbyRoomBadge = document.getElementById('lobby-room-badge');
  const lobbyPList = document.getElementById('lobby-p-list');
  const lobbyWaitingInfo = document.getElementById('lobby-waiting-info');
  const btnCreateRoom = document.getElementById('btn-create-room');
  const btnLobbyPlay = document.getElementById('btn-lobby-play');
  const btnLobbyExit = document.getElementById('btn-lobby-exit');
  const countdownOverlay = document.getElementById('countdown-overlay');
  const countdownText = document.getElementById('countdown-text');

  const gameOverOverlay = document.getElementById('gameover-overlay');
  const gameOverTitle = document.getElementById('gameover-title');
  const gameOverDesc = document.getElementById('gameover-desc');
  const resultLabel = document.getElementById('result-label');
  const finalScoreText = document.getElementById('final-score');
  const resultUnit = document.getElementById('result-unit');
  const btnRetry = document.getElementById('btn-retry');
  const welcomeBestVal = document.getElementById('welcome-best-val');
  const globalRanking = document.getElementById('global-ranking');
  const globalRankingList = document.getElementById('global-ranking-list');
  const scoreSubmitStatus = document.getElementById('score-submit-status');
  const scoreSubmitRetry = document.getElementById('score-submit-retry');
  const globalRankingHeading = globalRanking?.querySelector('.global-ranking-heading strong') || null;

  // 보드 뷰(타일 DOM 캐시) · 드래그 컨트롤러(히트테스트/드래그 선) · HUD
  const boardView = createBoardView({
    boardElement,
    boardWrapper,
    size: BOARD_SIZE,
    getDisplayValue,
    isBigNumberTile: tileData => tileData?.baseValue > getCurrentTileMax()
  });

  const dragController = createDragController({
    boardWrapper,
    dragLine,
    dragLineGlow,
    size: BOARD_SIZE,
    getTileEl: (row, col) => boardView.getTileEl(row, col)
  });

  const hud = createHud({
    scoreVal,
    bestScoreVal,
    welcomeBestVal,
    comboVal,
    comboBadge,
    timerContainer,
    timerBar,
    timerText,
    feverPanel,
    feverTimerFill,
    feverTimerText
  });
  const starTimeView = createStarTimeView({
    panel: document.getElementById('star-panel'),
    boardWrapper,
    required: STAR_REQUIRED,
    multiplier: STAR_SCORE_MULTIPLIER
  });

  function updateStarTime(now = playClock.now()) {
    starTimeView.render(starTime.sync(now));
  }

  function resetStarTime() {
    starTime.reset();
    starTimeView.reset(starTime.state);
  }
  resetStarTime();

  // 보드 지오메트리는 레이아웃이 바뀌면 무효화하고, 다음 히트테스트에서 지연 측정
  // (스크롤/리사이즈 이벤트마다 동기 레이아웃을 강제하지 않는다)
  window.addEventListener('resize', () => dragController.invalidate());
  window.addEventListener('orientationchange', () => dragController.invalidate());
  window.addEventListener('scroll', () => dragController.invalidate(), { passive: true });

  hud.setBestScore(bestScore);
  const savedNickname = safeStorage.getItem('seq_pang_nickname') || '';
  playerNicknameInput.value = savedNickname;
  lobbyNicknameInput.value = savedNickname;

  function updateFeverUI() {
    const isVisible = fever.active || fever.ending;
    const isSuperActive = fever.active && fever.tier === 'super';
    gameContainer.classList.toggle('fever-active', fever.active);
    gameContainer.classList.toggle('super-fever-active', isSuperActive);
    boardWrapper.classList.toggle('fever-active', fever.active);
    boardWrapper.classList.toggle('super-fever-active', isSuperActive);

    const percentage = fever.active
      ? Math.max(0, Math.min(100, (fever.timeLeftMs / fever.durationMs) * 100))
      : 0;
    hud.setFeverPanel({
      visible: isVisible,
      superActive: isSuperActive,
      percentage,
      text: fever.active
        ? `${fever.label} · ${(fever.timeLeftMs / 1000).toFixed(1)}s · 점수 ×${fever.scoreMultiplier}`
        : '피버 종료!'
    });
  }

  function resetFeverState() {
    if (fever.timer) {
      clearInterval(fever.timer);
      fever.timer = null;
    }
    if (fever.rollbackTimer) {
      clearTimeout(fever.rollbackTimer);
      fever.rollbackTimer = null;
    }
    fever.active = false;
    fever.ending = false;
    fever.tier = 'normal';
    fever.type = null;
    fever.amount = 0;
    fever.label = '';
    fever.negativeValues = null;
    fever.scoreMultiplier = FEVER_SCORE_MULTIPLIER;
    fever.durationMs = FEVER_DURATION_MS;
    fever.timeLeftMs = 0;
    pendingFeverSpawn = null;
    boardWrapper.classList.remove('fever-active', 'super-fever-active', 'fever-rollback');
    gameContainer.classList.remove('fever-active', 'super-fever-active');
    feverPanel.classList.remove('super-fever');
    updateFeverUI();
  }

  // ── 하이퍼팡: 한 판 100만점 돌파 시 숫자 범위 1~12 확장 ──
  function maybeTriggerHyperPang() {
    // 유예 중에는 곧 게임오버 — 하이퍼팡 모달을 띄우지 않는다
    if (hyperPangTriggered || isGameOver || !isGameActive || timeoutGraceActive || pangCinematicActive) return;
    if (score < HYPER_PANG_SCORE_THRESHOLD) return;

    hyperPangTriggered = true;
    hyperPangPaused = true;
    isGameActive = false; // 타이머·조작 정지 (모달 + 카운트다운 동안)
    syncTimerRunning();
    isDragging = false;
    clearSelection();
    showHyperPangModal();
  }

  function showHyperPangModal() {
    const overlay = document.createElement('div');
    overlay.className = 'hyper-pang-overlay';

    const modal = document.createElement('section');
    modal.className = 'hyper-pang-modal';

    const title = document.createElement('h2');
    title.textContent = '하이퍼팡 돌입!';

    const copy = document.createElement('p');
    copy.className = 'hyper-pang-copy';
    copy.innerHTML = '<strong>1,000,000점</strong> 돌파!<br>이제부터 숫자 범위가 <strong>1~12</strong>로 확장됩니다.<br>보너스 <strong>+5초</strong>!';

    const confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'hyper-pang-confirm';
    confirmButton.textContent = '알겠어요!';
    confirmButton.addEventListener('click', () => {
      overlay.classList.remove('is-open');
      setTimeout(() => overlay.remove(), 180);
      beginHyperPang();
    });

    modal.append(title, copy, confirmButton);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    requestAnimationFrame(() => {
      overlay.classList.add('is-open');
      confirmButton.focus();
    });
    playSound('feverStart');
  }

  function beginHyperPang() {
    hyperPangActive = true;
    gameContainer.classList.add('hyper-pang');
    boardWrapper.classList.add('hyper-pang');

    // 보드 전체를 1~12 범위로 새로 생성 (제2막)
    boardData = createBoard(BOARD_SIZE, createNormalTileData);
    renderBoard();
    clearSelection();

    timeLeft = Math.min(MAX_TIME, timeLeft + HYPER_PANG_TIME_BONUS_S);
    updateTimerUI();

    startCountdownSequence(() => {
      hyperPangPaused = false;
      isGameActive = true;
      syncTimerRunning();
    });
  }

  // 알림은 보드 밖 고정 상태줄에서만 표시한다. 새 알림은 이전 알림을 대체한다.
  const infoToast = document.createElement('div');
  infoToast.className = 'game-toast';
  infoToast.setAttribute('role', 'status');
  infoToast.setAttribute('aria-live', 'polite');
  document.getElementById('game-status-slot').appendChild(infoToast);
  let infoToastTimer = null;

  function clearInfoToast() {
    clearTimeout(infoToastTimer);
    infoToastTimer = null;
    infoToast.classList.remove('show');
    infoToast.textContent = '';
  }

  function showInfoToast(message, variant = '', durationMs = GAME_NOTICE_DURATION_MS) {
    clearInfoToast();
    infoToast.textContent = message;
    infoToast.className = 'game-toast' + (variant ? ' game-toast--' + variant : '');
    infoToast.classList.add('show');
    infoToastTimer = setTimeout(clearInfoToast, durationMs);
  }

  // ── 드래그 중 실시간 판정선 ──────────────────────────────
  // 계산은 선택 타일 집합이 바뀔 때만(추가/백트래킹). pointer move마다 하지 않는다.
  // 손 뗄 때 판정(evaluateSequence)과 같은 classifyChain을 사용해 불일치를 차단한다.
  const chainRuleBadge = document.createElement('div');
  chainRuleBadge.className = 'chain-rule-badge';
  boardWrapper.appendChild(chainRuleBadge);
  let chainState = 'pending';
  let chainBadgeHideTimer = null;
  let chainBrokenShakeTimer = null;

  function formatChainBadgeText(chain) {
    if (chain.kind === 'AP') {
      return `공차 ${String(chain.ruleLabel).replace('-', '−')}`;
    }
    if (chain.allSame) return '공비 ×1';
    const label = chain.ruleLabel;
    if (typeof label === 'object' && label.type === 'fraction') {
      return `공비 ${String(label.numerator).replace('-', '−')}/${label.denominator}`;
    }
    const value = typeof label === 'object' ? label.value : label;
    return `공비 ×${String(value).replace('-', '−')}`;
  }

  function positionChainBadge() {
    const center = dragController.getLastCellCenterLocal();
    if (!center) return;
    const { width: wrapperWidth } = dragController.getWrapperSize();
    chainRuleBadge.style.top = `${center.y - 22}px`;
    chainRuleBadge.style.left = `${center.x}px`;
    // 좌우 클램프 — 배지 폭 측정은 선택 변경 시 1회뿐이라 부담 없음
    const badgeWidth = chainRuleBadge.offsetWidth;
    const clampedX = Math.min(
      Math.max(center.x, badgeWidth / 2 + 8),
      wrapperWidth - badgeWidth / 2 - 8
    );
    chainRuleBadge.style.left = `${clampedX}px`;
  }

  function hideChainBadge() {
    if (chainBadgeHideTimer) {
      clearTimeout(chainBadgeHideTimer);
      chainBadgeHideTimer = null;
    }
    chainRuleBadge.classList.remove('show', 'is-broken');
  }

  function resetChainFeedback() {
    chainState = 'pending';
    delete boardWrapper.dataset.chainState;
    hideChainBadge();
  }

  function updateChainFeedback() {
    if (selectedTiles.length === 0) {
      resetChainFeedback();
      return;
    }

    const chain = classifyChain(selectedTiles.map(t => t.value));
    const previousState = chainState;
    chainState = chain.state;
    boardWrapper.dataset.chainState = chain.state;

    if (chain.state === 'valid') {
      if (previousState !== 'valid') playSound('chainLock');
      if (chainBadgeHideTimer) {
        clearTimeout(chainBadgeHideTimer);
        chainBadgeHideTimer = null;
      }
      chainRuleBadge.classList.remove('is-broken');
      chainRuleBadge.textContent = formatChainBadgeText(chain);
      chainRuleBadge.classList.add('show');
      positionChainBadge();
      return;
    }

    if (chain.state === 'broken') {
      if (previousState === 'valid') {
        playSound('chainBreak');
        // 배지는 ✕로 바꿔 0.3초 후 숨김
        chainRuleBadge.classList.add('is-broken');
        chainRuleBadge.textContent = '✕';
        positionChainBadge();
        if (chainBadgeHideTimer) clearTimeout(chainBadgeHideTimer);
        chainBadgeHideTimer = setTimeout(() => {
          hideChainBadge();
        }, 300);
      } else {
        hideChainBadge();
      }
      const lastTile = selectedTiles[selectedTiles.length - 1]?.element;
      if (lastTile) {
        lastTile.classList.remove('chain-broken');
        void lastTile.offsetWidth;
        lastTile.classList.add('chain-broken');
        if (chainBrokenShakeTimer) clearTimeout(chainBrokenShakeTimer);
        chainBrokenShakeTimer = setTimeout(() => {
          lastTile.classList.remove('chain-broken');
          chainBrokenShakeTimer = null;
        }, 120);
      }
      return;
    }

    hideChainBadge();
  }

  function showFeverNotice(message) {
    showInfoToast(message, 'fever');
  }

  function startFeverMode(tile, origin) {
    const { feverType: type, feverAmount: amount, feverLabel: label, feverTier: tier = 'normal' } = tile;
    tickTimer();
    if (fever.active || fever.ending || isGameOver || !isGameActive || pangCinematicActive) return;
    if (pangRefillTimer !== null) setPangTimePaused(false);

    if (fever.rollbackTimer) {
      clearTimeout(fever.rollbackTimer);
      fever.rollbackTimer = null;
    }
    boardWrapper.classList.remove('fever-rollback');
    fever.active = true;
    fever.ending = false;
    fever.tier = tier;
    fever.type = type;
    fever.amount = amount;
    const tierName = tier === 'super' ? '슈퍼피버' : '피버';
    fever.label = type === 'negative' ? '음수 피버' : `${tierName} ${label}`;
    fever.scoreMultiplier = tier === 'super' ? SUPER_FEVER_SCORE_MULTIPLIER : FEVER_SCORE_MULTIPLIER;
    fever.durationMs = tier === 'super' ? SUPER_FEVER_DURATION_MS : getNormalFeverDurationMs();
    fever.timeLeftMs = fever.durationMs;
    showFeverNotice(`${fever.label}!`);
    if (type === 'negative') fever.negativeValues = createNegativeFeverValues(boardData, origin);
    // 빅넘버는 리필만 기다리면 조합할 재료가 늦게 모이므로 발동 즉시 일부 타일을 교체
    if (type === 'bigNumber') {
      seedBigNumberTiles();
    }
    playSound('feverStart');
    renderBoard();
    updateFeverUI();

  }

  function finishFeverMode() {
    if (!fever.active) return;
    const wasBigNumber = fever.type === 'bigNumber';

    if (fever.timer) {
      clearInterval(fever.timer);
      fever.timer = null;
    }

    fever.active = false;
    fever.ending = false;
    fever.tier = 'normal';
    fever.type = null;
    fever.amount = 0;
    fever.label = '';
    fever.negativeValues = null;
    fever.scoreMultiplier = FEVER_SCORE_MULTIPLIER;
    fever.durationMs = FEVER_DURATION_MS;
    fever.timeLeftMs = 0;
    isDragging = false;
    selectedTiles.forEach(t => t.element.classList.remove('selected', 'last-selected', 'matched'));
    selectedTiles = [];
    dragController.clear();
    resetChainFeedback();

    // 빅넘버 피버가 남긴 10 이상 타일은 롤백 연출과 함께 1~9로 원상복구
    if (wasBigNumber) {
      for (let r = 0; r < BOARD_SIZE; r++) {
        for (let c = 0; c < BOARD_SIZE; c++) {
          const tileData = boardData[r][c];
          if (tileData?.type === 'normal' && tileData.baseValue > getCurrentTileMax()) {
            boardData[r][c] = { ...createNormalTile(getCurrentTilePool()), isStar: !!boardData[r][c].isStar };
          }
        }
      }
    }

    showFeverNotice('피버 종료!');
    boardWrapper.classList.add('fever-rollback');
    renderBoard();
    updateFeverUI();

    fever.rollbackTimer = setTimeout(() => {
      boardWrapper.classList.remove('fever-rollback');
      fever.rollbackTimer = null;
    }, FEVER_ROLLBACK_MS);
  }

  function maybeQueueFeverSpawn(len, allSame) {
    if (len < FEVER_TRIGGER_MIN_LENGTH) return;
    if (allSame || fever.active || fever.ending || hasFeverTile()) return;

    const tier = isSuperFeverLive() && len >= SUPER_FEVER_TRIGGER_MIN_LENGTH ? 'super' : 'normal';
    // 이미 슈퍼피버가 대기 중이면 하향하지 않음
    if (pendingFeverSpawn === 'super') return;
    pendingFeverSpawn = tier;
  }

  function spawnQueuedFeverBlock() {
    if (!pendingFeverSpawn || fever.active || fever.ending || hasFeverTile()) {
      pendingFeverSpawn = null;
      return;
    }
    const tier = pendingFeverSpawn;

    const candidates = [];
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        if (boardData[r][c]?.type === 'normal') {
          candidates.push({ r, c });
        }
      }
    }

    if (candidates.length > 0) {
      const target = candidates[Math.floor(Math.random() * candidates.length)];
      boardData[target.r][target.c] = createFeverTileData(tier);
      showFeverNotice(tier === 'super' ? '슈퍼피버 블록 등장!' : '피버 블록 등장!');
    }

    pendingFeverSpawn = null;
  }

  function updateLobbyModeControls() {
    btnLobbyPlay.disabled = !currentIsHost;
    btnLobbyPlay.textContent = currentIsHost
      ? '시퀀스팡 플레이 시작 (방장)'
      : '방장이 시작할 때까지 기다리는 중';
    btnLobbyPlay.title = currentIsHost
      ? '모든 참가자의 게임을 동시에 시작합니다.'
      : '게임은 방장만 시작할 수 있습니다.';
  }

  // 1. 플레이 시작 (보드 생성 후 카운트다운 진입)
  function startGamePlay(mode = 'timeAttack') {
    setPangTimePaused(false);
    timerClock.reset();
    starComboPausedUntil = 0;
    currentGameMode = mode;
    scoreLabel.textContent = '현재 점수';
    welcomeOverlay.classList.add('hide');
    lobbyOverlay.classList.add('hide'); // 대기방도 확실하게 가림
    
    score = 0;
    combo = 0;
    maxCombo = 0;
    scoreSubmission = { session: currentGameSession, status: 'idle', payload: null };
    gameOverRankingRequestId++;
    timeLeft = MAX_TIME;
    comboTimeLeft = 5.0; // 콤보 타임아웃 초기화
    recentSuccessfulSequences = [];
    clearCount = 0;
    feverClearCount = 0;
    repeatedPathCount = 0;
    repeatedValuePatternCount = 0;
    crossPangCount = 0;
    fullPangCount = 0;
    maxChainLength = 0;
    lastSpurtEngaged = false;
    beatYesterdayAnnounced = false;
    hyperPangTriggered = false;
    hyperPangActive = false;
    hyperPangPaused = false;
    pangCinematicActive = false;
    gameOverAfterPang = false;
    takePendingNormalRefills();
    boardView.clearPangBurst();
    gameContainer.classList.remove('hyper-pang');
    boardWrapper.classList.remove('hyper-pang');
    isGameOver = false;
    isGameActive = false; // 카운트다운이 완전히 끝날 때까지 조작 제한
    selectedTiles = [];
    clearTimeoutGrace();
    resetChainFeedback();
    resetFeverState();

    resetStarTime();
    clearInfoToast();

    // 멀티플레이 모드일 때 서버에 시작 점수(0점) 전송하여 대시보드 리셋
    if (isMultiplayMode && socket && socket.connected) {
      socket.emit('updateScore', { score: 0 });
    }
    
    hud.setScore('0');
    hud.clearCombo();
    gameOverOverlay.classList.remove('show');
    globalRanking.hidden = true;
    scoreSubmitRetry.hidden = true;

    boardData = createBoard(BOARD_SIZE, createNormalTileData);
    boardView.build(boardData);
    dragController.measure();

    if (gameTimer) clearInterval(gameTimer);
    updateTimerUI();
    dragController.clear();

    // 중앙 카운트다운 시퀀스 작동 후 타이머 및 드래그 가동
    gameContainer.classList.add('game-active');
    pauseMenuBgm();
    startCountdownSequence(() => {
      isGameActive = true;
      syncTimerRunning();
      gameTimer = setInterval(tickTimer, 100);
    });
  }

  // 게임 시작 전 중앙 3, 2, 1 카운트다운 연출
  function startCountdownSequence(onComplete) {
    countdownOverlay.classList.add('show');
    
    const counts = ["3", "2", "1", "시작!"];
    let idx = 0;

    function nextCount() {
      if (idx >= counts.length) {
        countdownOverlay.classList.remove('show');
        countdownText.classList.remove('pop');
        if (onComplete) onComplete();
        return;
      }

      countdownText.textContent = counts[idx];
      countdownText.classList.remove('pop');
      
      // 리플로우 강제 트리거하여 CSS 트랜지션 강제 재시동
      countdownText.offsetHeight; 
      
      countdownText.classList.add('pop');
      
      playSound(idx === counts.length - 1 ? 'countdownGo' : 'countdownTick');

      idx++;
      setTimeout(nextCount, 1000);
    }

    nextCount();
  }

  function tickTimer() {
    if (isGameOver || !isGameActive) return;
    // Hidden/throttled tabs still consume elapsed active time. Only explicit
    // gameplay pauses (hyper-pang, cinematics, grace) stop this clock.
    updateStarTime();
    if (playClock.paused || timeoutGraceActive) return;
    const { elapsedMs, eligibleMs } = timerClock.takeFrame(starComboPausedUntil);
    let mainElapsedMs = elapsedMs;
    if (fever.active) {
      const elapsed = splitFeverElapsed(elapsedMs, fever.timeLeftMs);
      fever.timeLeftMs -= elapsed.feverElapsedMs;
      mainElapsedMs = elapsed.mainElapsedMs;
      if (fever.timeLeftMs <= 0) finishFeverMode();
      else updateFeverUI();
    }
    if (fever.ending || mainElapsedMs <= 0) return;
    timeLeft -= mainElapsedMs / 1000;
    if (timeLeft <= 0) {
      timeLeft = 0;
      // 3타일 이상 드래그 중이면 즉시 종료 대신 최대 1초 유예
      if (isDragging && selectedTiles.length >= 3) {
        enterTimeoutGrace();
        updateTimerUI();
        return;
      }
      triggerGameOver();
    }
    updateTimerUI();

    const comboElapsedMs = Math.min(mainElapsedMs, eligibleMs);
    tickComboTimer(comboElapsedMs / 1000);
  }

  // ── 0초 드래그 유예 ──────────────────────────────────────
  function enterTimeoutGrace() {
    timeoutGraceActive = true;
    syncTimerRunning();
    timerContainer.classList.add('grace');
    timerText.classList.add('grace');
    timeoutGraceTimer = setTimeout(() => {
      // 유예 안에 손을 떼지 않으면 현재 선택으로 강제 판정 후 종료
      if (!timeoutGraceActive || isGameOver) return;
      finishDrag();
    }, TIMEOUT_GRACE_MS);
  }

  function clearTimeoutGrace() {
    timeoutGraceActive = false;
    if (timeoutGraceTimer) {
      clearTimeout(timeoutGraceTimer);
      timeoutGraceTimer = null;
    }
    timerContainer.classList.remove('grace');
    timerText.classList.remove('grace');
  }

  function tickComboTimer(elapsedSeconds) {
    if (isGameOver || !isGameActive) return;
    // 성공/실패 규칙은 유지하고 STAR TIME 동안 콤보 만료만 잠시 보류한다.
    if (starTime.state.isStarTime) return;

    if (combo > 0) {
      comboTimeLeft -= elapsedSeconds;
      if (comboTimeLeft <= 0) {
        combo = 0;
        hud.clearCombo();
        // sfxManager 공용 AudioContext 사용 — 호출마다 새 컨텍스트를 만들지 않는다
        playSound('comboExpire');
      } else {
        // 콤보 배지에 남은 시간 앙증맞게 시각화
        hud.setComboSeconds(comboTimeLeft);
      }
    }
  }

  function isLastSpurtActive() {
    return lastSpurtEngaged && isGameActive && !isGameOver;
  }

  function updateTimerUI() {
    hud.setTimer(timeLeft, MAX_TIME);

    // 라스트팡: 5초 아래로 처음 내려가는 순간 발동, 이후 시간이 연장돼도 판이 끝날 때까지 유지
    if (!lastSpurtEngaged
      && isLastSpurtLive()
      && isGameActive
      && !isGameOver
      && timeLeft > 0
      && timeLeft <= LAST_SPURT_THRESHOLD_S) {
      lastSpurtEngaged = true;
      showInfoToast('라스트팡! 점수 ×2', 'last');
    }

    const lastSpurt = isLastSpurtActive();
    hud.setLastSpurt(lastSpurt);
    gameContainer.classList.toggle('last-spurt', lastSpurt);
  }


  function triggerGameOver() {
      clearTimeoutGrace();
      isGameOver = true;
      setPangTimePaused(false);
      syncTimerRunning();
      pangCinematicActive = false;
      gameOverAfterPang = false;
      takePendingNormalRefills();
      boardView.clearPangBurst();
      gameContainer.classList.remove('game-active', 'last-spurt');
      timerContainer.classList.remove('last-spurt');
      playSound('gameOver');
      isDragging = false;
      clearInterval(gameTimer);
      resetFeverState();
      resetStarTime();
      clearInfoToast();

    dragController.clear();
    resetChainFeedback();
    selectedTiles.forEach(t => t.element.classList.remove('selected', 'last-selected'));

    gameOverTitle.textContent = '타임 오버!';
    gameOverDesc.textContent = '수고하셨습니다. 당신의 기록은...';
    resultLabel.textContent = '최종 점수';
    finalScoreText.textContent = score;
    resultUnit.textContent = '점';

    // 멀티플레이 모드일 때 최종 점수 동기화 확인 사격 및 버튼 텍스트 대응
    if (isMultiplayMode) {
      globalRanking.hidden = true;
      gameOverDesc.textContent = '멀티 모드 점수는 방 안 순위표에만 표시됩니다.';
      if (socket && socket.connected) {
        socket.emit('updateScore', { score: score });
      }
      btnRetry.textContent = "대기실로 돌아가기";
    } else {
      btnRetry.textContent = "메인 화면으로 돌아가기";
    }

    gameOverOverlay.classList.add('show');
    if (currentGameMode === 'timeAttack' && !isMultiplayMode) {
      saveFinalScoreAndLoadLeaderboard();
    }
  }

  function setScoreSubmitStatus(message, state = '') {
    scoreSubmitStatus.textContent = message;
    scoreSubmitStatus.dataset.state = state;
  }

  function buildRankResultMessage(dailyRank) {
    if (!dailyRank?.rank) return '등록 완료!';

    if (dailyRank.rank <= 30) {
      return `등록 완료! 오늘 ${dailyRank.rank}위`;
    }

    const cutoff = dailyRank.top30Cutoff;
    if (Number.isFinite(cutoff) && cutoff >= score) {
      const gap = cutoff - score + 1;
      return `오늘 ${dailyRank.rank}위 · 30위까지 ${gap.toLocaleString('ko-KR')}점!`;
    }

    return `등록 완료! 오늘 ${dailyRank.rank}위`;
  }

  async function loadYesterdayTopBanner() {
    const banner = document.getElementById('yesterday-top-banner');
    const bannerText = document.getElementById('yesterday-top-text');
    if (!banner || !bannerText) return;

    try {
      const response = await fetchYesterdayTop();
      if (response?.top?.nickname && Number.isFinite(response.top.score)) {
        yesterdayTop = response.top;
        bannerText.textContent = `${yesterdayTop.nickname} · ${yesterdayTop.score.toLocaleString('ko-KR')}점 넘어보세요!`;
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    } catch {
      banner.hidden = true;
    }
  }

  async function loadGlobalLeaderboard(period = currentGameOverRankingPeriod) {
    currentGameOverRankingPeriod = period === 'weekly' ? 'weekly' : 'daily';
    const requestedPeriod = currentGameOverRankingPeriod;
    const requestId = ++gameOverRankingRequestId;
    updateGameOverRankingHeader();

    try {
      const response = await fetchLeaderboard(requestedPeriod);
      if (requestId !== gameOverRankingRequestId) return;
      updateGameOverRankingHeader(response);
      const { leaders = [] } = response;
      renderGlobalLeaderboard(globalRankingList, leaders);
    } catch (error) {
      if (requestId !== gameOverRankingRequestId) return;
      globalRankingList.innerHTML = '';
      const errorItem = document.createElement('li');
      errorItem.className = 'global-rank-empty';
      errorItem.textContent = error.message;
      globalRankingList.appendChild(errorItem);
    }
  }

  async function saveFinalScoreAndLoadLeaderboard() {
    if (isMultiplayMode) return;
    const submission = scoreSubmission;
    if (!submission || submission.status === 'pending') return;
    const isCurrent = () => submission === scoreSubmission
      && gameOverOverlay.classList.contains('show');

    globalRanking.hidden = false;
    scoreSubmitRetry.hidden = true;
    const nickname = (currentNickname || playerNicknameInput.value).trim();

    if (Array.from(nickname).length < 1 || Array.from(nickname).length > 10) {
      setScoreSubmitStatus('닉네임을 확인해주세요.', 'error');
      scoreSubmitRetry.hidden = false;
      await loadGlobalLeaderboard();
      return;
    }

    if (submission.status === 'submitted') {
      await loadGlobalLeaderboard();
      return;
    }

    if (!currentGameSession || !singleSessionStartedAt) {
      setScoreSubmitStatus('점수 기록을 확인할 수 없습니다.', 'error');
      await loadGlobalLeaderboard();
      return;
    }

    setScoreSubmitStatus('점수 등록 중...', 'loading');
    try {
      submission.status = 'pending';
      // Retries preserve the finished run, including its duration and credentials.
      submission.payload ||= {
        nickname,
        playerId,
        score,
        maxCombo,
        mode: 'timeAttack',
        gameSessionId: submission.session.gameSessionId,
        sessionToken: submission.session.sessionToken,
        playDurationMs: Math.max(1, Math.round(performance.now() - singleSessionStartedAt)),
        clearCount,
        feverClearCount,
        repeatedPathCount,
        repeatedValuePatternCount,
        crossPangCount,
        fullPangCount,
        maxChainLength
      };
      const submitResult = await submitScore(submission.payload);
      submission.status = 'submitted';
      if (!isCurrent()) return;
      setScoreSubmitStatus(buildRankResultMessage(submitResult?.dailyRank), 'success');
    } catch (error) {
      submission.status = 'failed';
      if (!isCurrent()) return;
      setScoreSubmitStatus(error.message, 'error');
      scoreSubmitRetry.hidden = false;
    }
    await loadGlobalLeaderboard();
  }

  function handleStart(clientX, clientY) {
    tickTimer();
    if (isGameOver || !isGameActive || fever.ending || pangCinematicActive) return;
    if (timeoutGraceActive) return; // 유예 중 새 드래그 금지 (진행 중 드래그만 허용)
    const cell = dragController.getCellAtPoint(clientX, clientY);
    if (cell) {
      const { row: r, col: c } = cell;
      const tileData = boardData[r][c];
      if (tileData?.type === 'fever') {
        boardData[r][c] = createNormalTileData();
        boardView.updateTile(r, c, boardData[r][c]);
        startFeverMode(tileData, cell);
        return;
      }
    }

    isDragging = true;
    if (cell) {
      selectTile(cell.row, cell.col);
    }
  }

  function handleMove(clientX, clientY) {
    if (!isDragging || isGameOver || !isGameActive || fever.ending || pangCinematicActive) return;
    const cell = dragController.getCellAtPoint(clientX, clientY);
    dragController.setPointer(clientX, clientY);
    if (!cell) return;

    const { row: r, col: c } = cell;

    if (selectedTiles.length > 1) {
      const lastSecond = selectedTiles[selectedTiles.length - 2];
      if (lastSecond.row === r && lastSecond.col === c) {
        const popped = selectedTiles.pop();
        popped.element.classList.remove('selected', 'last-selected');

        if (selectedTiles.length > 0) {
          selectedTiles[selectedTiles.length - 1].element.classList.add('last-selected');
        }

        dragController.setSelection(selectedTiles);
        updateChainFeedback();
        return;
      }
    }

    const isAlreadySelected = selectedTiles.some(t => t.row === r && t.col === c);
    if (isAlreadySelected) return;

    if (selectedTiles.length > 0) {
      const last = selectedTiles[selectedTiles.length - 1];
      if (!isNeighbor(last, cell)) return;
    }

    selectTile(r, c);
  }

  function handleEnd() {
    tickTimer();
    if (isDragging) finishDrag();
  }

  function finishDrag() {
    isDragging = false;
    dragController.clearPointer();

    // 유예 플래그는 판정이 끝날 때까지 유지해야 유예 중 하이퍼팡 진입이 막힌다
    const endedInGrace = timeoutGraceActive;

    if (selectedTiles.length >= 3) {
      evaluateSequence();
    } else {
      clearSelection();
    }

    // 유예 중 팡이 완성되면 필살기 연출까지 온전히 보여준 뒤 게임오버
    if (endedInGrace && !isGameOver) {
      timeLeft = 0;
      updateTimerUI();
      if (pangCinematicActive) {
        clearTimeoutGrace();
        gameOverAfterPang = true;
      } else {
        triggerGameOver();
      }
    }
  }

  function selectTile(r, c) {
    const tileData = boardData[r][c];
    const tileElement = boardView.getTileEl(r, c);
    if (!tileData || !tileElement || tileData.type === 'fever') return;
    if (pangRefillTimer !== null) setPangTimePaused(false);
    const val = getDisplayValue(tileData);

    if (selectedTiles.length > 0) {
      selectedTiles[selectedTiles.length - 1].element.classList.remove('last-selected');
    }

    tileElement.classList.add('selected', 'last-selected');
    selectedTiles.push({
      row: r,
      col: c,
      value: val,
      element: tileElement
    });

    dragController.setSelection(selectedTiles);
    updateChainFeedback();
    // 드래그 시작(step 0)부터 반음씩 상행하는 타일음
    playSound('tileSelect', { step: selectedTiles.length - 1 });
  }

  // 반복 페널티 배수 — 엔진에 상수 주입
  const repeatMultipliers = {
    pathScoreMultiplier: REPEATED_PATH_SCORE_MULTIPLIER,
    patternScoreMultiplier: REPEATED_PATTERN_SCORE_MULTIPLIER,
    pathTimeMultiplier: REPEATED_PATH_TIME_MULTIPLIER,
    patternTimeMultiplier: REPEATED_PATTERN_TIME_MULTIPLIER
  };

  // 판정 — 드래그 중 실시간 판정과 동일한 classifyChain을 사용한다
  function evaluateSequence() {
    const values = selectedTiles.map(t => t.value);
    const len = values.length;
    const chain = classifyChain(values);

    if (chain.state === 'valid') {
      const chainTier = getChainTier(len, chain.allSame);
      if (chainTier === 'cross' || chainTier === 'full') {
        pangCinematicActive = true;
        setPangTimePaused(true);
        isDragging = false;
        dragController.clearPointer();
      }
      // combo + 1 = 이번 성공 반영 후 콤보 — 화음 루트 이조 기준
      playSound('sequenceSuccess', { combo: combo + 1, len });
      const repeatResult = classifyRepeat(recentSuccessfulSequences, selectedTiles, values, repeatMultipliers);
      clearCount++;
      if (fever.active) feverClearCount++;
      if (repeatResult.type === 'path') repeatedPathCount++;
      if (repeatResult.type === 'pattern') repeatedValuePatternCount++;
      maxChainLength = Math.max(maxChainLength, len);
      pushHistory(recentSuccessfulSequences, {
        pathSignature: getPathSignature(selectedTiles),
        valueSignature: getValueSignature(values)
      }, RECENT_SEQUENCE_LIMIT);

      combo++;
      if (combo > maxCombo) {
        maxCombo = combo;
      }

      // 콤보 제한 시간 5초 완전 충전 리셋
      comboTimeLeft = 5.0;

      // 선택 수열만 검사: 크로스·풀보드의 부수 제거는 별을 추가 지급하지 않는다.
      // 다섯 번째 별을 획득한 수열부터 즉시 ×2를 적용한다.
      const now = playClock.now();
      const starEvent = starTime.collect(
        selectedTiles.some(t => boardData[t.row][t.col]?.isStar), now
      );
      // 리필 애니메이션 전에 같은 타일을 다시 입력해도 이미 얻은 별은 중복 지급하지 않는다.
      selectedTiles.forEach(t => { boardData[t.row][t.col].isStar = false; });
      updateStarTime(now);
      starComboPausedUntil = starTime.state.isStarTime
        ? now + starTime.state.starTimeRemaining * 1000 : 0;
      const starMultiplier = starTime.state.isStarTime ? STAR_SCORE_MULTIPLIER : 1;
      if (starEvent?.type === 'started') starTimeView.notify('STAR TIME!');
      else if (starEvent?.type === 'extended') {
        const added = Number(starEvent.added.toFixed(1));
        starTimeView.notify(added > 0 ? `+${added}s ⭐` : '최대 시간 ⭐');
      } else if (starEvent?.type === 'collected') starTimeView.notify('+1 ⭐');
      else if (starTime.state.isStarTime && len >= 5) starTimeView.notify(`${len}연쇄! ⭐`);

      const feverMultiplier = fever.active ? fever.scoreMultiplier : 1;
      const lastSpurtMultiplier = isLastSpurtActive() ? LAST_SPURT_SCORE_MULTIPLIER : 1;
      const totalMultiplier = feverMultiplier * lastSpurtMultiplier * starMultiplier;
      const points = computePoints({
        len,
        combo,
        repeatMultiplier: repeatResult.scoreMultiplier,
        feverMultiplier,
        lastSpurtMultiplier,
        starMultiplier
      });

      // ── 6·7연쇄 티어: 크로스팡(십자 추가 제거) / 풀보드팡(전판 재생성) ──
      // 추가 제거 타일은 콤보·반복 기록·maxChainLength에 영향 없음(수열 1개로만 카운트).
      const lastCell = selectedTiles[selectedTiles.length - 1];
      const matchedTiles = selectedTiles.slice();
      let pangExtraCells = [];
      let pangExtraPoints = 0;
      if (chainTier === 'cross' || chainTier === 'full') {
        const selectedKeys = new Set(selectedTiles.map(t => `${t.row}:${t.col}`));
        const candidateCells = [];
        if (chainTier === 'cross') {
          candidateCells.push(...getCrossCells(lastCell, BOARD_SIZE));
        } else {
          for (let r = 0; r < BOARD_SIZE; r++) {
            for (let c = 0; c < BOARD_SIZE; c++) {
              candidateCells.push({ row: r, col: c });
            }
          }
        }
        // 연쇄 타일·피버 블록은 추가 제거에서 제외 (피버 블록 보존)
        pangExtraCells = candidateCells.filter(cell =>
          !selectedKeys.has(`${cell.row}:${cell.col}`)
          && boardData[cell.row][cell.col]?.type !== 'fever');
        pangExtraPoints = Math.round(Math.round(pangExtraCells.length * CROSS_PANG_POINTS_PER_TILE
          * feverMultiplier * lastSpurtMultiplier) * starMultiplier);

        if (chainTier === 'cross') {
          crossPangCount++;
          showInfoToast(`${CROSS_PANG_LABEL} +${pangExtraPoints.toLocaleString('ko-KR')}`, 'cross');
          playSound('crossPang');
        } else {
          fullPangCount++;
          showInfoToast(`${FULL_PANG_LABEL} +${pangExtraPoints.toLocaleString('ko-KR')}`, 'full');
          playSound('fullPang');
        }
      }

      score += points + pangExtraPoints;

      // 어제의 1등 기록 돌파 연출 (싱글 타임어택만)
      if (!isMultiplayMode && currentGameMode === 'timeAttack'
        && yesterdayTop?.score != null && !beatYesterdayAnnounced && score > yesterdayTop.score) {
        beatYesterdayAnnounced = true;
        showInfoToast('어제의 1등을 넘었어요!');
      }

      if (score > bestScore) {
        bestScore = score;
        safeStorage.setItem('seq_pang_best', bestScore);
        hud.setBestScore(bestScore);
      }

      hud.setScore(score, { pop: true });

      // 멀티플레이 모드일 때 서버에 실시간 점수 업데이트 전송
      if (isMultiplayMode && socket && socket.connected) {
        socket.emit('updateScore', { score: score });
      }

      hud.setCombo(combo, comboTimeLeft);

      // ── 수열 종류·공차별 시간 보너스 (+0.5 고정 가산, 반복 페널티 포함) ──
      const bonusTime = getTimeBonus({
        kind: chain.kind,
        diff: chain.diff,
        ratio: chain.ratio,
        allSame: chain.allSame,
        repeatTimeMultiplier: repeatResult.timeMultiplier
      });

      // 티어 시간 보너스도 피버 중에는 기존 50% 규칙으로 피버 시간에 가산
      const tierTimeBonus = chainTier === 'cross' ? CROSS_PANG_TIME_BONUS_S
        : chainTier === 'full' ? FULL_PANG_TIME_BONUS_S : 0;
      const totalTimeBonus = bonusTime + tierTimeBonus;

      if (fever.active) {
        fever.timeLeftMs = Math.min(MAX_TIME * 1000, fever.timeLeftMs + (totalTimeBonus * 1000 * getFeverTimeBonusRate()));
        updateFeverUI();
      } else {
        timeLeft = Math.min(MAX_TIME, timeLeft + totalTimeBonus);
        updateTimerUI();
      }

      spawnFloatingScore(lastCell.element, points, totalMultiplier, repeatResult.type);
      boardView.spawnSequenceHint(lastCell.element, chain.kind, chain.ruleLabel);
      maybeQueueFeverSpawn(len, chain.allSame);

      matchedTiles.forEach(t => t.element.classList.add('matched'));
      if (chainTier === 'cross' || chainTier === 'full') {
        // 팡 연출·보드 리필 사이에 이전 선택선이 한 프레임 다시 그려지지 않도록
        // 선택 데이터는 유지한 채 SVG 렌더 상태만 즉시 비운다.
        dragController.clear();
        resetChainFeedback();

        // 팡 이름·제거 범위·타일 폭발을 같은 타임라인에 표시한 뒤 리필한다.
        const removedCells = [
          ...matchedTiles.map(t => ({ row: t.row, col: t.col })),
          ...pangExtraCells
        ];
        // 앞선 일반 팡도 같은 보드에서 판정됐다. 연출이 끝나면 함께 한 번만 리필한다.
        const refillCells = removedCells.concat(takePendingNormalRefills());
        const origin = { row: lastCell.row, col: lastCell.col };

        setTimeout(() => {
          if (!pangCinematicActive) return;
          const cinematicMs = boardView.triggerPangBurst(removedCells, origin, {
            tier: chainTier,
            label: chainTier === 'full' ? FULL_PANG_LABEL : CROSS_PANG_LABEL,
            extraPoints: pangExtraPoints,
            durationMs: PANG_BURST_MS,
            staggerMs: PANG_BURST_STAGGER_MS,
            settleMs: PANG_BURST_SETTLE_MS
          });

          setTimeout(() => {
            if (!pangCinematicActive) return;
            const fallMs = eliminateAndRefill(refillCells);
            pangCinematicActive = false;

            if (gameOverAfterPang) {
              gameOverAfterPang = false;
              timeLeft = 0;
              updateTimerUI();
              triggerGameOver();
              return;
            }
            pangRefillTimer = setTimeout(() => setPangTimePaused(false), fallMs);
            maybeTriggerHyperPang();
          }, cinematicMs);
        }, PANG_BURST_LEAD_IN_MS);
      } else {
        // 제거 대상을 판정 시점에 스냅샷 — 350ms 안에 새 드래그가 시작돼도
        // 그 타일이 함께 제거되지 않는다
        const removedCells = matchedTiles.map(t => ({ row: t.row, col: t.col }));
        const timer = setTimeout(() => {
          pendingNormalRefills.delete(timer);
          eliminateAndRefill(removedCells);
          maybeTriggerHyperPang();
        }, 350);
        pendingNormalRefills.set(timer, removedCells);
      }

    } else {
      playSound('sequenceFail');
      combo = 0;
      hud.clearCombo();
      timeLeft = Math.max(0, timeLeft - 3.0);
      updateTimerUI();

      triggerFailureShock();

      selectedTiles.forEach(t => t.element.classList.add('sequence-invalid'));
      setTimeout(() => {
        clearSelection();
      }, 300);
    }
  }

  // anchorEl을 인자로 받는다 — maybeTriggerHyperPang이 clearSelection으로
  // selectedTiles를 비운 뒤에도 안전해야 한다 (100만 점 돌파 시점)
  function spawnFloatingScore(anchorEl, points, multiplier = 1, repeatType = 'new') {
    const multiplierLabel = multiplier > 1 ? ` ×${multiplier}` : '';
    const repeatLabel = repeatType === 'path' ? ' · 반복 경로' : repeatType === 'pattern' ? ' · 반복 수열' : '';
    boardView.spawnFloatingScore(anchorEl, `+${points}${multiplierLabel}${repeatLabel}`, { fever: multiplier > 1 });
  }

  function triggerFailureShock() {
    timerContainer.classList.add('shake');
    boardWrapper.classList.add('shake');

    setTimeout(() => {
      timerContainer.classList.remove('shake');
      boardWrapper.classList.remove('shake');
    }, 400);
  }

  function eliminateAndRefill(removedCells) {
    // 유예 종료 등 게임오버 이후 예약된 타임아웃은 실행하지 않는다
    if (isGameOver) return 0;
    const { board: nextBoard, spawned } = collapseAndRefill(boardData, removedCells, createNormalTileData);
    boardData = nextBoard;

    spawnQueuedFeverBlock();
    boardView.clearPangBurst();
    const fallMs = boardView.renderGravityRefill(boardData, { spawned });
    clearSelection();
    return fallMs;
  }

  function takePendingNormalRefills() {
    const cells = [];
    for (const [timer, removedCells] of pendingNormalRefills) {
      clearTimeout(timer);
      cells.push(...removedCells);
    }
    pendingNormalRefills.clear();
    return cells;
  }

  function clearSelection() {
    selectedTiles.forEach(t => {
      t.element.classList.remove('selected', 'last-selected', 'matched', 'sequence-invalid');
    });
    selectedTiles = [];
    dragController.clear();
    resetChainFeedback();
  }

  // ----------------------------------------------------
  // 5. 이벤트 바인딩
  // ----------------------------------------------------
  bindDragInput({
    boardWrapper, eventTarget: window,
    start: handleStart, move: handleMove, end: handleEnd,
    cancel() {
      isDragging = false;
      clearSelection(); // Cancellation never evaluates or scores a chain.
    }
  });

  // ----------------------------------------------------
  // 실시간 멀티플레이어 소켓 로직 연동
  // ----------------------------------------------------
  let socket = null;
  let isMultiplayMode = false;
  let currentRoomId = "";
  let currentNickname = "";
  let currentIsHost = false;
  let currentGameMode = 'timeAttack';
  let currentGameOverRankingPeriod = 'daily';
  let gameOverRankingRequestId = 0;
  const playerId = getOrCreatePlayerId();
  updateLobbyModeControls();
  setupGameOverRankingControls();
  updateGameOverRankingHeader();
  loadYesterdayTopBanner();

  function getOrCreatePlayerId() {
    const storageKey = 'seq_pang_player_id';
    const savedPlayerId = safeStorage.getItem(storageKey);
    if (savedPlayerId) return savedPlayerId;

    const nextPlayerId = `player_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    safeStorage.setItem(storageKey, nextPlayerId);
    return nextPlayerId;
  }

  function getGameOverRankingTitle(period = currentGameOverRankingPeriod) {
    if (period === 'weekly') return '주간 랭킹 TOP 30';
    return '오늘 랭킹 TOP 30';
  }

  function getGameOverRankingMeta(response = null, period = currentGameOverRankingPeriod) {
    if (period === 'daily') {
      return response?.rankingDay || '';
    }
    return response?.rankingWeekStart ? formatWeekRange(response.rankingWeekStart) : '';
  }

  function updateGameOverRankingHeader(response = null) {
    if (globalRankingHeading) {
      globalRankingHeading.textContent = getGameOverRankingTitle();
    }

    const metaElement = document.getElementById('global-ranking-meta');
    const dailyButton = document.getElementById('btn-global-ranking-daily');
    const weeklyButton = document.getElementById('btn-global-ranking-weekly');

    if (metaElement) {
      metaElement.textContent = getGameOverRankingMeta(response);
    }
    if (dailyButton) {
      dailyButton.dataset.active = String(currentGameOverRankingPeriod === 'daily');
    }
    if (weeklyButton) {
      weeklyButton.dataset.active = String(currentGameOverRankingPeriod === 'weekly');
    }
  }

  function setupGameOverRankingControls() {
    if (!globalRanking || document.getElementById('global-ranking-meta')) return;

    const tabs = document.createElement('div');
    tabs.className = 'ranking-period-tabs';
    tabs.innerHTML = `
      <button type="button" class="ranking-period-tab" id="btn-global-ranking-daily" data-period="daily" data-active="true">오늘 랭킹</button>
      <button type="button" class="ranking-period-tab" id="btn-global-ranking-weekly" data-period="weekly" data-active="false">주간 랭킹</button>
    `;

    const meta = document.createElement('p');
    meta.className = 'ranking-period-meta';
    meta.id = 'global-ranking-meta';

    globalRanking.insertBefore(tabs, globalRankingList);
    globalRanking.insertBefore(meta, globalRankingList);
  }

  function setNicknameError(input, message = '') {
    document.getElementById(`${input.id}-error`).textContent = message;
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    } else {
      input.removeAttribute('aria-invalid');
    }
  }

  function validateNickname(input, noSpaces = false) {
    const nickname = input.value.trim();
    if (Array.from(nickname).length < 1 || Array.from(nickname).length > 10) {
      setNicknameError(input, '닉네임을 1~10자로 입력해 주세요.');
      return false;
    }
    if (noSpaces && /\s/.test(nickname)) {
      setNicknameError(input, '닉네임에는 공백을 사용할 수 없어요.');
      return false;
    }
    setNicknameError(input);
    return true;
  }

  for (const input of [playerNicknameInput, lobbyNicknameInput]) {
    input.addEventListener('input', () => setNicknameError(input));
  }
  playerNicknameInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && !btnSingleStart.disabled) {
      event.preventDefault();
      btnSingleStart.click();
    }
  });

  function rememberNickname(nickname) {
    currentNickname = nickname;
    playerNicknameInput.value = nickname;
    lobbyNicknameInput.value = nickname;
    safeStorage.setItem('seq_pang_nickname', nickname);
  }

  // 싱글 플레이 시작
  btnSingleStart.addEventListener('click', async () => {
    const nickname = playerNicknameInput.value.trim();
    if (!validateNickname(playerNicknameInput)) return;
    const startError = document.getElementById('single-start-error');
    startError.hidden = true;
    rememberNickname(nickname);
    isMultiplayMode = false;
    leaderboardPanel.style.display = 'none';
    btnSingleStart.disabled = true;
    btnSingleStart.setAttribute('aria-busy', 'true');
    btnSingleStart.textContent = '준비 중…';
    try {
      currentGameSession = await createGameSession(nickname, playerId);
      singleSessionStartedAt = performance.now();
      startGamePlay('timeAttack');
    } catch (error) {
      currentGameSession = null;
      singleSessionStartedAt = 0;
      if (error?.message?.includes('닉네임')) {
        setNicknameError(playerNicknameInput, error.message);
      } else {
        startError.textContent = '게임을 시작하지 못했어요. 잠시 후 다시 시도해 주세요.';
        startError.hidden = false;
      }
    } finally {
      btnSingleStart.disabled = false;
      btnSingleStart.removeAttribute('aria-busy');
      btnSingleStart.textContent = '혼자서 팡!';
    }
  });

  // 멀티 대기방 화면으로 이동
  btnMultiLobby.addEventListener('click', () => {
    if (playerNicknameInput.value.trim()) {
      lobbyNicknameInput.value = playerNicknameInput.value.trim();
    }
    modeSelection.style.display = 'none';
    multiLobbyCard.style.display = 'flex';
    lobbyNicknameInput.focus();
  });

  // 모드 선택으로 돌아가기
  btnLobbyBack.addEventListener('click', () => {
    multiLobbyCard.style.display = 'none';
    modeSelection.style.display = 'flex';
  });

  // 실시간 소켓 연결 및 리스너 등록
  async function initSocketConnection() {
    if (socket) return socket;

    socket = await createSocketClient();

    socket.on('connect', () => {
      console.log("🟢 서버 연결 성공: ", socket.id);
    });

    socket.on('roomJoined', ({ roomId, nickname }) => {
      currentRoomId = roomId;
      rememberNickname(nickname);
      currentIsHost = false;
      updateLobbyModeControls();

      // UI 전환: 대기방 카드 닫고, 대기방 오버레이 열기
      multiLobbyCard.style.display = 'none';
      modeSelection.style.display = 'flex'; // 다음 재방문을 위해 초기화
      roomBadge.textContent = `방 코드: ${roomId}`;
      lobbyRoomBadge.textContent = `방 코드: ${roomId}`;
      
      // 웰컴 오버레이를 완전히 가림 (relative 레이아웃 겹침 차단)
      welcomeOverlay.classList.add('hide');
      
      lobbyOverlay.classList.remove('hide');
      leaderboardPanel.style.display = 'none'; // 대기 중에는 인게임 리더보드 숨김
    });

    // 대기방 인원 변동 수신 (점수 및 실시간 랭킹 순위표 포함)
    socket.on('lobbyUpdate', ({ players, hostId }) => {
      lobbyPList.innerHTML = '';
      currentIsHost = socket?.id === hostId;
      updateLobbyModeControls();
      lobbyWaitingInfo.textContent = currentIsHost
        ? `현재 ${players.length}/${MAX_ROOM_PLAYERS}명 · 준비되면 전체 게임을 시작하세요.`
        : `현재 ${players.length}/${MAX_ROOM_PLAYERS}명 · 방장이 시작할 때까지 기다리는 중입니다.`;
      players.forEach((p, index) => {
        const isMe = p.nickname === currentNickname;
        const rank = index + 1;
        
        // 랭킹 뱃지 이모지
        let rankEmoji = `<span>${rank}등</span>`;
        if (rank === 1) rankEmoji = '<span class="rank-tone rank-tone-gold">🏆 1등</span>';
        else if (rank === 2) rankEmoji = '<span class="rank-tone rank-tone-silver">🥈 2등</span>';
        else if (rank === 3) rankEmoji = '<span class="rank-tone rank-tone-bronze">🥉 3등</span>';

        const pItem = document.createElement('div');
        pItem.className = `lobby-p-item ${isMe ? 'is-me' : ''}`;
        
        const crownHtml = p.isHost ? '<span class="host-crown">👑</span>' : '';
        const hostBadgeHtml = p.isHost ? '<span class="host-lbl">방장</span>' : '';
        const meTagHtml = isMe ? ' <small class="me-tag">(나)</small>' : '';
        
        pItem.innerHTML = `
          <div class="lobby-player-meta">
            <span class="lobby-rank-badge">${rankEmoji}</span>
            <span class="lobby-p-name">
              ${crownHtml}${escapeHTML(p.nickname)}${meTagHtml}${hostBadgeHtml}
            </span>
          </div>
          <span class="lobby-p-score">
            ${(p.score || 0).toLocaleString()}점
          </span>
        `;
        lobbyPList.appendChild(pItem);
      });
    });

    socket.on('errorMsg', (msg) => {
      alert(`⚠️ 오류: ${msg}`);
      if (socket) {
        socket.disconnect();
        socket = null;
      }
      lobbyOverlay.classList.add('hide');
      welcomeOverlay.classList.remove('hide');
      isMultiplayMode = false;
      currentIsHost = false;
      updateLobbyModeControls();
    });

    socket.on('leaderboardUpdate', (players) => {
      updateLeaderboardUI(players);
    });

    socket.on('gameStart', () => {
      lobbyOverlay.classList.add('hide');
      leaderboardPanel.style.display = 'block';
      startGamePlay('timeAttack');
    });

    socket.on('disconnect', () => {
      console.warn("🔴 서버 연결 종료");
    });
    return socket;
  }

  // 대기방 새로 만들기 클릭
  btnCreateRoom.addEventListener('click', async () => {
    const nickname = lobbyNicknameInput.value.trim();
    if (!validateNickname(lobbyNicknameInput, true)) return;
    rememberNickname(nickname);
    
    // 무작위 6자리 방 코드 생성 (알파벳 대문자만)
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let generatedRoomId = "";
    for (let i = 0; i < 6; i++) {
      generatedRoomId += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    isMultiplayMode = true;
    currentGameSession = null;
    singleSessionStartedAt = 0;
    try {
      await initSocketConnection();
    } catch (error) {
      socket = null;
      alert('?좑툘 ?곌껐???쒖옉?섏? 紐삵뻽?듬땲?? ?좎떆 ???ㅼ떆 ?쒕룄?댁＜?몄슂.');
      return;
    }

    // 서버에 방 생성 및 입장 전송
    socket.emit('joinRoom', { roomId: generatedRoomId, nickname, create: true });
  });

  // 대기방 참여 버튼 클릭 (직접 코드 기입)
  btnJoinRoom.addEventListener('click', async () => {
    const nickname = lobbyNicknameInput.value.trim();
    const roomId = lobbyRoomIdInput.value.trim().toUpperCase();

    if (!validateNickname(lobbyNicknameInput, true)) return;
    rememberNickname(nickname);
    if (!roomId) {
      alert("방 코드를 입력해주세요!");
      lobbyRoomIdInput.focus();
      return;
    }
    if (roomId.length !== 6 || !/^[A-Z]{6}$/.test(roomId)) {
      alert("방 코드는 영어 알파벳 6자리여야 합니다!");
      lobbyRoomIdInput.focus();
      return;
    }

    isMultiplayMode = true;
    currentGameSession = null;
    singleSessionStartedAt = 0;
    try {
      await initSocketConnection();
    } catch (error) {
      socket = null;
      alert('?좑툘 ?곌껐???쒖옉?섏? 紐삵뻽?듬땲?? ?좎떆 ???ㅼ떆 ?쒕룄?댁＜?몄슂.');
      return;
    }

    // 서버에 방 입장 전송
    socket.emit('joinRoom', { roomId, nickname });
  });

  // 대기실에서 방장이 전체 플레이어의 게임을 동시에 시작
  btnLobbyPlay.addEventListener('click', () => {
    if (!currentIsHost) return;
    if (!socket || !socket.connected) {
      alert('서버 연결이 끊겼습니다. 방에 다시 입장해주세요!');
      return;
    }
    btnLobbyPlay.disabled = true;
    btnLobbyPlay.textContent = '⏳ 게임 시작 신호 전송 중...';
    socket.emit('startGame');
  });

  // 대기방 코드 클릭 시 클립보드 복사
  lobbyRoomBadge.addEventListener('click', () => {
    if (!currentRoomId) return;
    navigator.clipboard.writeText(currentRoomId).then(() => {
      const originalText = lobbyRoomBadge.textContent;
      lobbyRoomBadge.textContent = "📋 복사 완료!";
      lobbyRoomBadge.classList.add('is-copied');
      setTimeout(() => {
        lobbyRoomBadge.textContent = `방 코드: ${currentRoomId}`;
        lobbyRoomBadge.classList.remove('is-copied');
      }, 1200);
    }).catch(err => {
      console.error("복사 실패: ", err);
    });
  });

  // 대기방 나가기 버튼 클릭 이벤트
  btnLobbyExit.addEventListener('click', () => {
    lobbyOverlay.classList.add('hide');
    welcomeOverlay.classList.remove('hide');
    if (socket) {
      socket.disconnect();
      socket = null;
    }
    isMultiplayMode = false;
    currentIsHost = false;
    updateLobbyModeControls();
    leaderboardPanel.style.display = 'none';
  });

  // 실시간 리더보드 드로잉 렌더링
  function updateLeaderboardUI(players) {
    leaderboardList.innerHTML = '';
    renderLeaderboard(leaderboardList, players, currentNickname);
  }

  function escapeHTML(str) {
    return str.replace(/[&<>'"]/g, 
      tag => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;'
      }[tag] || tag)
    );
  }

  btnRetry.addEventListener('click', () => {
    gameOverRankingRequestId++;
    isGameActive = false;
    syncTimerRunning();
    void resumeMenuBgm();
    gameOverOverlay.classList.remove('show');

    if (isMultiplayMode) {
      // 멀티플레이 모드인 경우, 소켓 끊지 않고 대기방으로 유턴!
      lobbyOverlay.classList.remove('hide');
      leaderboardPanel.style.display = 'none'; // 대기방에서는 리더보드 가림
      
      // 내 게임 화면 점수 및 상태 초기화
      score = 0;
      combo = 0;
      maxCombo = 0;
      scoreVal.textContent = '0';
      comboVal.textContent = '0';
      comboBadge.style.display = 'none';
      
      // 대기실 복귀 즉시 최신 대기방 정보(점수/참여자 목록) 재조회 요청!
      if (socket && socket.connected) {
        socket.emit('requestLobbyUpdate');
      }
      // 내 점수를 유지하여 대기방 순위표에 뽐낼 수 있도록 하며, 0점 리셋은 다음 게임 플레이 시작 버튼을 누를 때 수행합니다.
    } else {
      // 싱글플레이 모드인 경우, 웰컴 메인 화면으로 귀환
      welcomeOverlay.classList.remove('hide');
    }
  });

  scoreSubmitRetry.addEventListener('click', () => {
    saveFinalScoreAndLoadLeaderboard();
  });

  document.addEventListener('click', event => {
    if (!event.target?.id) return;

    if (event.target.id === 'btn-global-ranking-daily') {
      loadGlobalLeaderboard('daily');
    }

    if (event.target.id === 'btn-global-ranking-weekly') {
      loadGlobalLeaderboard('weekly');
    }
  });
    
  const savedRoom = getSavedMultiplayerRoom();
  if (savedRoom) {
    isMultiplayMode = true;
    void initSocketConnection().then(() => socket.emit('joinRoom', savedRoom)).catch(() => {
      isMultiplayMode = false;
    });
  }

}
