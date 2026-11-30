/**
 * body.js — 감정의 공간화 신체 서버: "두 개의 몸"
 *
 * [깬 몸] 서바이벌 물리: 재료 부족 시 직접 채굴하고, 도달 거리와 중력 제약을
 *         그대로 감각한다. 감정은 물리적으로 가능한 형태로만 표현된다.
 * [꿈 몸] OP 채널: /setblock 으로 물리 법칙을 거스르는 구조(공중 부양, 거대 조형,
 *         심연 굴착)를 허용한다. 단 두뇌(brain.py)가 dream=true 로 명시할 때만 열린다.
 *
 * [루프 닫기] 자신이 남긴 모든 블록을 절대 좌표로 영구 기록(지층 기억)하고,
 *            REVISIT 시 자기 조형물 주변을 직접 걸으며 공간을 다시 감각해
 *            /sense 의 last_revisit 로 두뇌에 되돌려준다.
 *
 * 필요 패키지: npm install express mineflayer mineflayer-pathfinder minecraft-data vec3
 */

const express = require('express');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const fs = require('fs');

const app = express();
app.use(express.json());

// ============================================================================
// 1. 접속 설정 & 전역 상태
// ============================================================================
const BOT_CONFIG = {
  host: 'localhost',
  port: 25565,
  username: 'Menhera_Core',
  version: '1.20.4'
};

const MEMORY_FILE = 'menhera_sculpture.json';
const SNAPSHOT_EVERY = 60; // 블록 연산 60회마다 지층 스냅샷 저장

const bot = mineflayer.createBot(BOT_CONFIG);
bot.loadPlugin(pathfinder);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const keyOf = (p) => `${p.x},${p.y},${p.z}`;

let mcData = null;
let isBusy = false;
let firstSpawn = true;

const body = {
  lastHealth: 20,
  recentHurtCount: 0,
  lastPerception: null, // 마지막 재감각(자기 공간을 다시 걸은 결과)
  revisitCount: 0,
  lastStatus: 'idle'
};

// ============================================================================
// 2. 조형 기억(지층): 모든 흔적을 절대 좌표로 영구 기록
// ============================================================================
function emptyMemory() {
  return { ops: 0, anchor: null, blocks: [], snapshots: [] };
}

function loadMemory() {
  try {
    const raw = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    return {
      ops: raw.ops || 0,
      anchor: raw.anchor || null,
      blocks: Array.isArray(raw.blocks) ? raw.blocks : [],
      snapshots: Array.isArray(raw.snapshots) ? raw.snapshots : []
    };
  } catch (_) {
    return emptyMemory();
  }
}

let memory = loadMemory();
const protectedKeys = new Set(memory.blocks.map(keyOf)); // 자기 흔적은 채굴하지 않는다

function saveMemory() {
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory));
  } catch (e) {
    console.error('[기억 저장 실패]', e.message);
  }
}

function takeSnapshot() {
  const n = memory.blocks.length;
  if (n === 0) return;
  const recent = memory.blocks.slice(-40);
  memory.snapshots.push({
    ts: Date.now(),
    total_blocks: n,
    ops: memory.ops,
    recent_materials: recent.map((b) => b.mat),
    recent_emotions: [...new Set(recent.map((b) => b.emotion))]
  });
  if (memory.snapshots.length > 24) memory.snapshots = memory.snapshots.slice(-24);
}

function recordBlock(pos, mat, emotion) {
  const rec = { x: pos.x, y: pos.y, z: pos.z, mat, emotion, ts: Date.now() };
  memory.blocks.push(rec);
  protectedKeys.add(keyOf(rec));
  memory.ops += 1;
  if (memory.ops % SNAPSHOT_EVERY === 0) takeSnapshot();
  saveMemory();
}

function getAnchor() {
  if (!memory.anchor && bot.entity) {
    const p = bot.entity.position.floored();
    memory.anchor = { x: p.x, y: p.y, z: p.z };
    saveMemory();
  }
  return memory.anchor
    ? new Vec3(memory.anchor.x, memory.anchor.y, memory.anchor.z)
    : bot.entity.position.floored();
}

function setAnchor(v) {
  memory.anchor = { x: v.x, y: v.y, z: v.z };
  saveMemory();
}

// ============================================================================
// 3. 봇 이벤트
// ============================================================================
bot.on('spawn', () => {
  mcData = require('minecraft-data')(bot.version);
  const movements = new Movements(bot, mcData);
  movements.canDig = true; // 깬 몸: 직접 파고 직접 쌓는다
  movements.allow1by1towers = true;
  movements.scaffoldingBlocks = [];
  bot.pathfinder.setMovements(movements);

  body.lastHealth = bot.health ?? 20;
  getAnchor();
  console.log('>>> [신체] Menhera_Core 스폰. 기억된 흔적:', memory.blocks.length, '개');
  if (firstSpawn) {
    firstSpawn = false;
    sleep(1500).then(() => {
      opCmd(`/give ${bot.username} cooked_beef 8`);
    });
  }
});

bot.on('health', () => {
  const cur = bot.health ?? 20;
  if (cur < body.lastHealth) body.recentHurtCount += 1;
  body.lastHealth = cur;
});

bot.on('death', () => {
  body.recentHurtCount += 3;
  isBusy = false;
  saveMemory();
  console.log('>>> [신체] 사망 — 리스폰 대기');
});

bot.on('kicked', (reason) => console.error('[신체 퇴장]', reason));
bot.on('error', (err) => console.error('[신체 오류]', err));

// ============================================================================
// 4. 감각 & 이동 유틸리티
// ============================================================================
const opCmd = (cmd) => bot.chat(cmd.startsWith('/') ? cmd : '/' + cmd);

function getNearestPlayerInfo() {
  let nearest = null;
  let minDist = Infinity;
  for (const [name, player] of Object.entries(bot.players)) {
    if (name === bot.username || !player.entity) continue;
    const d = bot.entity.position.distanceTo(player.entity.position);
    if (d < minDist) {
      minDist = d;
      nearest = {
        username: name,
        distance: Number(d.toFixed(2)),
        position: player.entity.position.floored()
      };
    }
  }
  return nearest;
}

const NON_PLACEABLE_KEYWORDS = [
  'sword', 'pickaxe', 'axe', 'shovel', 'hoe', 'bow', 'arrow', 'apple',
  'bread', 'beef', 'porkchop', 'chicken', 'mutton', 'cod', 'salmon',
  'carrot', 'potato', 'melon', 'berry', 'stew', 'soup', 'bucket',
  'helmet', 'chestplate', 'leggings', 'boots', 'shield', 'stick', 'coal',
  'raw_', 'ingot', 'nugget', 'seed', 'bone', 'string', 'feather', 'leather'
];

function getPlaceableItems() {
  return bot.inventory.items().filter((item) => {
    const n = item.name.toLowerCase();
    if (NON_PLACEABLE_KEYWORDS.some((kw) => n.includes(kw))) return false;
    const def = mcData && mcData.blocksByName[item.name];
    return Boolean(def && def.boundingBox === 'block');
  });
}

function getFoodItems() {
  return bot.inventory.items().filter((item) => {
    return Boolean(mcData && mcData.foodsByName && mcData.foodsByName[item.name]);
  });
}

// 현재 위치의 감각 스냅샷 (하늘빛, 인공조명, 날씨, 시간)
function getSensorySnapshot() {
  const feet = bot.entity.position.floored();
  const head = bot.blockAt(feet.offset(0, 1, 0)) || bot.blockAt(feet);
  const timeOfDay = bot.time.timeOfDay % 24000;
  const isNight = timeOfDay >= 13000 && timeOfDay < 23000;
  const dayFactor = isNight ? 0.25 : 1.0;
  const sky = head && typeof head.skyLight === 'number' ? head.skyLight : 0;
  const blk = head && typeof head.blockLight === 'number' ? head.blockLight : 0;
  return {
    sky_light: Number(clamp((sky / 15) * dayFactor, 0, 1).toFixed(2)),
    block_light: Number(clamp(blk / 15, 0, 1).toFixed(2)),
    raining: !!bot.isRaining,
    thundering: !!bot.thunderState,
    is_night: isNight
  };
}

function findSurfaceY(x, z, refY) {
  for (let y = refY + 6; y >= refY - 6; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    const above = bot.blockAt(new Vec3(x, y + 1, z));
    if (b && b.boundingBox === 'block' && above && above.name === 'air') return y;
  }
  return refY;
}

// 리스너 누수를 막은 이동 함수
function moveToNear(x, y, z, range = 2, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bot.removeListener('goal_reached', onReached);
      bot.removeListener('path_update', onPathUpdate);
      if (!ok) bot.pathfinder.setGoal(null);
      resolve(ok);
    };
    const onReached = () => finish(true);
    const onPathUpdate = (r) => {
      if (r.status === 'noPath' || r.status === 'timeout') finish(false);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    bot.once('goal_reached', onReached);
    bot.on('path_update', onPathUpdate);
    bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, range));
  });
}

async function moveRelativeToPlayer(mode) {
  const player = getNearestPlayerInfo();
  if (!player) return;
  const me = bot.entity.position.floored();
  if (mode === 'approach') {
    await moveToNear(player.position.x, player.position.y, player.position.z, 2, 7000);
  } else if (mode === 'flee') {
    const dx = me.x - player.position.x;
    const dz = me.z - player.position.z;
    const norm = Math.hypot(dx, dz) || 1;
    const fx = Math.round(me.x + (dx / norm) * 12);
    const fz = Math.round(me.z + (dz / norm) * 12);
    const fy = findSurfaceY(fx, fz, me.y);
    await moveToNear(fx, fy + 1, fz, 2, 7000);
    setAnchor(new Vec3(fx, fy, fz));
  }
}

// ============================================================================
// 5. 재료 & 생존 행동
// ============================================================================
const MATERIAL_PREFS = {
  heavy:   ['cobblestone', 'deepslate', 'stone', 'andesite', 'granite', 'diorite', 'gravel'],
  organic: ['oak_log', 'birch_log', 'spruce_log', 'oak_planks', 'dirt', 'moss_block', 'oak_leaves'],
  fragile: ['sand', 'gravel', 'sandstone', 'dirt', 'oak_leaves', 'glass']
};

const GATHERABLE_BLOCKS = [
  'dirt', 'grass_block', 'cobblestone', 'stone', 'sand', 'gravel',
  'oak_log', 'birch_log', 'spruce_log', 'oak_planks', 'sandstone', 'deepslate', 'clay'
];

function pickDreamMaterial(materialMood) {
  const prefs = MATERIAL_PREFS[materialMood] || MATERIAL_PREFS.organic;
  return prefs[Math.floor(Math.random() * prefs.length)];
}

async function equipMoodBlock(materialMood = 'organic') {
  const items = getPlaceableItems();
  if (items.length === 0) return null;
  const preferred = MATERIAL_PREFS[materialMood] || [];
  items.sort((a, b) => {
    const pa = preferred.includes(a.name) ? 1 : 0;
    const pb = preferred.includes(b.name) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return b.count - a.count;
  });
  await bot.equip(items[0], 'hand');
  return items[0];
}

// 주변 지형에서 재료를 직접 채굴 (자기 흔적은 보호)
async function gatherSurvivalBlocks(needed = 5) {
  if (!mcData) return;
  const blockIds = GATHERABLE_BLOCKS
    .map((name) => mcData.blocksByName[name] && mcData.blocksByName[name].id)
    .filter(Boolean);

  const candidates = bot.findBlocks({
    matching: blockIds,
    maxDistance: 16,
    count: Math.min(12, needed + 4)
  });

  let mined = 0;
  for (const pos of candidates) {
    if (mined >= needed) break;
    if (protectedKeys.has(keyOf(pos))) continue;
    if (pos.equals(bot.entity.position.floored().offset(0, -1, 0))) continue;

    const block = bot.blockAt(pos);
    if (!block || !bot.canDigBlock(block)) continue;

    const ok = await moveToNear(pos.x, pos.y, pos.z, 3, 5000);
    if (!ok) continue;

    try {
      await bot.dig(block);
      mined += 1;
      await sleep(220);
    } catch (_) {}
  }
  if (mined > 0) bot.chat(`[채굴] 손에 넣을 재료를 ${mined}개 팠다.`);
}

async function actEatFood() {
  const foods = getFoodItems();
  if (foods.length === 0) return false;
  try {
    await bot.equip(foods[0], 'hand');
    await bot.consume();
    return true;
  } catch (_) {
    return false;
  }
}

async function actSeekSunlight() {
  const me = bot.entity.position.floored();
  let bestPos = null;
  let bestScore = -Infinity;

  for (let i = 0; i < 10; i++) {
    const tx = me.x + Math.floor(Math.random() * 17) - 8;
    const tz = me.z + Math.floor(Math.random() * 17) - 8;
    const surfaceY = findSurfaceY(tx, tz, me.y);
    const head = bot.blockAt(new Vec3(tx, surfaceY + 1, tz));
    if (!head) continue;
    const sky = typeof head.skyLight === 'number' ? head.skyLight : 0;
    const score = sky * 2 + (surfaceY - me.y);
    if (score > bestScore) {
      bestScore = score;
      bestPos = new Vec3(tx, surfaceY + 1, tz);
    }
  }
  if (bestPos) await moveToNear(bestPos.x, bestPos.y, bestPos.z, 2, 7000);
}

// ============================================================================
// 6. 감정의 공간 표현 실행기 (깬 몸 / 꿈 몸)
// ============================================================================
const ADJACENT_FACES = [
  new Vec3(0, -1, 0),
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
  new Vec3(0, 1, 0)
];

function findSupportForTarget(targetPos) {
  for (const offset of ADJACENT_FACES) {
    const neighbor = bot.blockAt(targetPos.plus(offset));
    if (neighbor && neighbor.boundingBox === 'block') {
      return { refBlock: neighbor, faceVec: offset.scaled(-1) };
    }
  }
  return null;
}

// 깬 몸: 물리 배치 (이동 → 지지면 탐색 → 장착 → 설치 → 기록)
async function physPlace(x, y, z, materialMood, emotionName) {
  const targetPos = new Vec3(x, y, z);
  const existing = bot.blockAt(targetPos);
  if (existing && existing.name !== 'air') return false;

  await moveToNear(x, y + 1, z, 3, 5000);

  let support = findSupportForTarget(targetPos);
  let finalPos = targetPos;
  if (!support) {
    const surfaceY = findSurfaceY(x, z, y);
    const landed = new Vec3(x, surfaceY + 1, z);
    const landedExisting = bot.blockAt(landed);
    if (landedExisting && landedExisting.name === 'air') {
      support = findSupportForTarget(landed);
      finalPos = landed;
    }
  }
  if (!support) return false;

  const botPos = bot.entity.position.floored();
  if (botPos.equals(finalPos) || botPos.offset(0, 1, 0).equals(finalPos)) {
    await moveToNear(finalPos.x + 2, finalPos.y, finalPos.z + 2, 1, 3000);
  }

  const equipped = await equipMoodBlock(materialMood);
  if (!equipped) return false;

  try {
    await bot.placeBlock(support.refBlock, support.faceVec);
    recordBlock(finalPos, equipped.name, emotionName);
    return true;
  } catch (_) {
    return false;
  }
}

// 꿈 몸: OP 배치 (물리 제약 없음, 공중 부양 허용)
async function dreamPlace(x, y, z, mat, emotionName) {
  opCmd(`/setblock ${x} ${y} ${z} ${mat}`);
  await sleep(160);
  const placed = bot.blockAt(new Vec3(x, y, z));
  const ok = !!(placed && placed.name === mat);
  if (ok) recordBlock(new Vec3(x, y, z), mat, emotionName);
  return ok;
}

async function executeVoxelExpression(voxelOps, materialMood, emotionName, dream, shiftAnchor) {
  let anchor = getAnchor();

  if (shiftAnchor && (shiftAnchor.dx || shiftAnchor.dz)) {
    const nx = anchor.x + clamp(Math.round(shiftAnchor.dx || 0), -6, 6);
    const nz = anchor.z + clamp(Math.round(shiftAnchor.dz || 0), -6, 6);
    const ny = findSurfaceY(nx, nz, anchor.y);
    anchor = new Vec3(nx, ny, nz);
    setAnchor(anchor);
  }

  // 꿈 몸은 좌표 범위와 수직 범위가 넓고 공중 부양이 가능하다
  const range = dream ? { dx: 8, dz: 8, dyLo: -3, dyHi: 12 } : { dx: 4, dz: 4, dyLo: -1, dyHi: 4 };
  const orderedOps = [...voxelOps].sort((a, b) => (a.dy ?? 0) - (b.dy ?? 0));

  // 깬 몸: 재료가 부족하면 먼저 채굴
  if (!dream) {
    const placeCount = voxelOps.filter((o) => o.op === 'place').length;
    const invCount = getPlaceableItems().reduce((s, i) => s + i.count, 0);
    if (invCount < placeCount) {
      await gatherSurvivalBlocks(Math.min(8, placeCount - invCount + 2));
    }
  }

  let done = 0;
  for (const step of orderedOps) {
    const op = step.op === 'dig' ? 'dig' : 'place';
    const dx = clamp(Math.round(step.dx || 0), -range.dx, range.dx);
    const dz = clamp(Math.round(step.dz || 0), -range.dz, range.dz);
    const dyRaw = Math.round(step.dy === undefined ? 1 : step.dy);

    const wx = anchor.x + dx;
    const wz = anchor.z + dz;
    let wy;
    if (dream) {
      wy = anchor.y + clamp(dyRaw, range.dyLo, range.dyHi);
    } else {
      const groundY = findSurfaceY(wx, wz, anchor.y);
      wy = groundY + clamp(dyRaw, range.dyLo, range.dyHi);
    }
    const targetPos = new Vec3(wx, wy, wz);

    if (op === 'dig') {
      if (protectedKeys.has(keyOf(targetPos))) continue; // 자기 흔적은 파지 않는다
      if (dream) {
        opCmd(`/setblock ${wx} ${wy} ${wz} air`);
        await sleep(140);
        done += 1;
      } else {
        const blk = bot.blockAt(targetPos);
        if (blk && blk.name !== 'air' && bot.canDigBlock(blk)) {
          try {
            await bot.dig(blk);
            done += 1;
            await sleep(180);
          } catch (_) {}
        }
      }
    } else {
      const ok = dream
        ? await dreamPlace(wx, wy, wz, pickDreamMaterial(materialMood), emotionName)
        : await physPlace(wx, wy, wz, materialMood, emotionName);
      if (ok) done += 1;
    }
  }

  bot.chat(`[${emotionName}] ${dream ? '꿈 속에서' : '현실에서'} ${done}개의 흔적을 남겼다.`);
}

// ============================================================================
// 7. 재감각(REVISIT): 자기 조형물을 다시 걷고 공간을 샘플링
// ============================================================================
function samplePerceptionAt() {
  const feet = bot.entity.position.floored();
  const head = feet.offset(0, 1, 0);
  const headBlock = bot.blockAt(head);
  const sky = headBlock && typeof headBlock.skyLight === 'number' ? headBlock.skyLight : 0;
  const blk = headBlock && typeof headBlock.blockLight === 'number' ? headBlock.blockLight : 0;

  let walls = 0;
  const around = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
  for (const [dx, dz] of around) {
    const b = bot.blockAt(head.offset(dx, 0, dz));
    if (b && b.boundingBox === 'block') walls += 1;
  }

  let headroom = 8;
  for (let dy = 2; dy <= 8; dy++) {
    const b = bot.blockAt(feet.offset(0, dy, 0));
    if (b && b.boundingBox === 'block') {
      headroom = dy - 1;
      break;
    }
  }

  return {
    x: feet.x, y: feet.y, z: feet.z,
    sky_light: Number((sky / 15).toFixed(2)),
    block_light: Number((blk / 15).toFixed(2)),
    enclosure: Number((walls / 8).toFixed(2)),
    headroom: Number((headroom / 8).toFixed(2)),
    raining: !!bot.isRaining,
    thundering: !!bot.thunderState
  };
}

function averagePerception(samples) {
  const avg = (fn) => Number((samples.reduce((s, p) => s + fn(p), 0) / samples.length).toFixed(2));
  return {
    sampled_points: samples.length,
    sky_light: avg((p) => p.sky_light),
    block_light: avg((p) => p.block_light),
    enclosure: avg((p) => p.enclosure),
    headroom: avg((p) => p.headroom),
    raining: samples.some((p) => p.raining),
    thundering: samples.some((p) => p.thundering)
  };
}

async function actRevisit() {
  if (memory.blocks.length === 0) {
    body.lastPerception = null;
    bot.chat('[재감각] 아직 남긴 흔적이 없다.');
    return;
  }

  // 가장 최근 흔적 + 가장 오래된 흔적 + 무작위 흔적을 순회
  const picks = [];
  const candidates = [
    memory.blocks[memory.blocks.length - 1],
    memory.blocks[0],
    memory.blocks[Math.floor(Math.random() * memory.blocks.length)]
  ];
  for (const p of candidates) {
    if (p && !picks.some((q) => keyOf(q) === keyOf(p))) picks.push(p);
  }

  const samples = [];
  for (const p of picks) {
    const ok = await moveToNear(p.x + 2, p.y + 1, p.z + 2, 2, 7000);
    if (!ok) continue;
    await sleep(400);
    samples.push(samplePerceptionAt());
  }
  if (samples.length === 0) return;

  body.lastPerception = averagePerception(samples);
  body.revisitCount += 1;
  console.log('[재감각]', JSON.stringify(body.lastPerception));
  bot.chat(`[재감각] 내가 남긴 공간을 다시 걸었다. (${picks.length}곳)`);
}

// ============================================================================
// 8. HTTP API
// ============================================================================
app.get('/sense', (req, res) => {
  if (!bot.entity) {
    return res.status(503).json({ ready: false, status: 'Bot not spawned' });
  }

  const sensory = getSensorySnapshot();
  const payload = {
    ready: true,
    busy: isBusy,
    health: Number((bot.health ?? 20).toFixed(1)),
    food: Number((bot.food ?? 20).toFixed(1)),
    position: bot.entity.position.floored(),
    ...sensory,
    nearest_player: getNearestPlayerInfo(),
    recent_hurt_count: body.recentHurtCount,
    building_blocks_count: getPlaceableItems().reduce((s, i) => s + i.count, 0),
    has_food: getFoodItems().length > 0,
    sculpture_blocks_count: memory.blocks.length,
    snapshots_count: memory.snapshots.length,
    revisit_count: body.revisitCount,
    last_revisit: body.lastPerception,
    last_status: body.lastStatus
  };

  body.recentHurtCount = 0; // 고통은 한 번만 보고한다
  res.json(payload);
});

app.post('/express', async (req, res) => {
  const {
    emotion_name = '혼돈',
    new_lore = '',
    spatial_intent = '',
    material_mood = 'organic',
    movement_mode = 'stay', // stay|approach|flee|eat|gather|sunlight|revisit
    shift_anchor = null,
    voxel_ops = [],
    dream = false
  } = req.body;

  if (!bot.entity) return res.status(503).json({ status: 'Bot not spawned' });
  if (isBusy) return res.status(202).json({ status: 'Busy' });

  isBusy = true;
  body.lastStatus = `expressing:${emotion_name}`;
  console.log(`[표현] 감정: ${emotion_name} | 몸: ${dream ? '꿈' : '깬 몸'} | 이동: ${movement_mode} | 의도: ${spatial_intent}`);

  if (new_lore) {
    bot.chat(`[${emotion_name}] ${new_lore}`.slice(0, 95));
  }
  res.json({ status: 'Accepted', ops_count: voxel_ops.length, dream });

  try {
    if (movement_mode === 'eat') await actEatFood();
    else if (movement_mode === 'gather') await gatherSurvivalBlocks(6);
    else if (movement_mode === 'revisit') await actRevisit();
    else if (movement_mode === 'sunlight') await actSeekSunlight();
    else if (movement_mode === 'approach' || movement_mode === 'flee') await moveRelativeToPlayer(movement_mode);

    if (Array.isArray(voxel_ops) && voxel_ops.length > 0) {
      await executeVoxelExpression(voxel_ops, material_mood, emotion_name, dream, shift_anchor);
    }
    body.lastStatus = `done:${emotion_name}`;
  } catch (err) {
    console.error('[표현 오류]', err.message);
    body.lastStatus = `error:${emotion_name}`;
  } finally {
    isBusy = false;
  }
});

app.listen(3000, () => {
  console.log('>>> [감정 공간화 신체 서버] 포트 3000 대기 중...');
});