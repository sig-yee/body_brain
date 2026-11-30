/**
 * body.js — 서바이벌 모드 일반맵 전용 멘헤라 AI 신체(Embodiment) 서버
 *           (재료·건축은 OP /give·/setblock·/fill, 식사·이동·피격·리스폰은 서바이벌)
 *
 * 필요 패키지 설치:
 *   npm install express mineflayer mineflayer-pathfinder minecraft-data vec3
 */

const express = require('express');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');

const app = express();
app.use(express.json());

// ============================================================================
// 1. 마인크래프트 서버 접속 설정
// ============================================================================
const BOT_CONFIG = {
  host: 'localhost',
  port: 25565,
  username: 'Menhera_Core',
  version: '1.20.4'
};

const bot = mineflayer.createBot(BOT_CONFIG);
bot.loadPlugin(pathfinder);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// 2. OP 커맨드 유틸리티
// ============================================================================
const opCmd = (cmd) => bot.chat(cmd.startsWith('/') ? cmd : '/' + cmd);

async function giveItem(name, count = 64) {
  opCmd(`/give ${bot.username} ${name} ${count}`);
  await sleep(200);
}

async function setBlock(x, y, z, block) {
  opCmd(`/setblock ${x} ${y} ${z} ${block}`);
  await sleep(120);
}

async function fillBlocks(x1, y1, z1, x2, y2, z2, block) {
  // keep 모드: 기존 블록은 보존하고 공기만 채움
  opCmd(`/fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${block} keep`);
  await sleep(150);
}

async function clearBlock(x, y, z) {
  opCmd(`/setblock ${x} ${y} ${z} air`);
  await sleep(100);
}

async function updateSpawnPoint() {
  if (!bot.entity) return;
  const p = bot.entity.position.floored();
  opCmd(`/spawnpoint ${bot.username} ${p.x} ${p.y} ${p.z}`);
}

// 감정 → 건축 재료 매핑 (시각적 정서 표현)
function pickMaterial(emotionName) {
  const map = {
    '고독감':   ['stone', 'cobblestone', 'deepslate'],
    '절망':     ['sand', 'gravel', 'dirt'],
    '불안':     ['dirt', 'gravel'],
    '공포':     ['dirt', 'gravel'],
    '인정 욕구': ['oak_planks', 'sandstone', 'oak_log'],
    '사랑':     ['oak_planks', 'sandstone'],
    '낙관':     ['oak_planks', 'sandstone'],
    '고독욕':   ['stone', 'cobblestone'],
    '질투':     ['stone', 'cobblestone'],
    '공격성':   ['cobblestone', 'deepslate'],
    '굴욕감':   ['stone', 'cobblestone'],
    '우려':     ['cobblestone', 'dirt'],
  };
  const list = map[emotionName] || ['dirt', 'oak_planks', 'stone'];
  return list[Math.floor(Math.random() * list.length)];
}

// ============================================================================
// 3. 전역 상태
// ============================================================================
let mcData = null;
let defaultMovements = null;
let isBusy = false;
let firstSpawn = true;

const sensoryBuffer = {
  recentHurtCount: 0,
  lastHealth: 20,
  placedBlocks: [],
  lastActionStatus: 'idle'
};

// 인벤토리에서 설치 가능한 블록 판별용 (sense 응답 building_blocks_count에 사용)
const NON_PLACEABLE_KEYWORDS = [
  'sword', 'pickaxe', 'axe', 'shovel', 'hoe', 'bow', 'arrow', 'apple',
  'bread', 'beef', 'porkchop', 'chicken', 'mutton', 'cod', 'salmon',
  'carrot', 'potato', 'melon', 'berry', 'stew', 'soup', 'bucket',
  'helmet', 'chestplate', 'leggings', 'boots', 'shield', 'stick', 'coal',
  'raw_', 'ingot', 'nugget', 'seed', 'bone', 'string', 'feather', 'leather'
];

// ============================================================================
// 4. 봇 이벤트
// ============================================================================
bot.on('spawn', async () => {
  mcData = require('minecraft-data')(bot.version);
  defaultMovements = new Movements(bot, mcData);
  defaultMovements.canDig = false;
  defaultMovements.allow1by1towers = false;
  defaultMovements.scafoldingBlocks = [];
  bot.pathfinder.setMovements(defaultMovements);

  sensoryBuffer.lastHealth = bot.health ?? 20;
  console.log('>>> [신체] Menhera_Core가 눈을 떴습니다.');

  await sleep(1500);

  // 최초 로그인 시에만 지급 (리스폰마다 중복 지급 방지)
  if (firstSpawn) {
    firstSpawn = false;
    await giveItem('cooked_beef', 8);
    await giveItem('dirt', 64);
    await giveItem('oak_planks', 64);
  }

  await updateSpawnPoint();
});

bot.on('death', () => {
  sensoryBuffer.recentHurtCount += 3;
  isBusy = false;
  console.log('>>> [신체] 사망 — 리스폰 대기');
});

bot.on('health', () => {
  const cur = bot.health ?? 20;
  if (cur < sensoryBuffer.lastHealth) {
    sensoryBuffer.recentHurtCount += 1;
  }
  sensoryBuffer.lastHealth = cur;
});

bot.on('kicked', (reason) => console.error('[신체 퇴장]', reason));
bot.on('error', (err) => console.error('[신체 오류]', err));

// ============================================================================
// 5. 유틸리티
// ============================================================================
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

function getPlaceableInventoryItems() {
  return bot.inventory.items().filter((item) => {
    const n = item.name.toLowerCase();
    if (NON_PLACEABLE_KEYWORDS.some((kw) => n.includes(kw))) return false;
    const blockDef = mcData && mcData.blocksByName[item.name];
    return Boolean(blockDef && blockDef.boundingBox === 'block');
  });
}

function getFoodItems() {
  return bot.inventory.items().filter((item) => {
    return mcData && mcData.foodsByName && Boolean(mcData.foodsByName[item.name]);
  });
}

function getSkyLightLevel() {
  if (!bot.entity) return 0;
  const pos = bot.entity.position.floored();
  const block = bot.blockAt(pos);
  if (!block) return 0;
  const timeOfDay = bot.time.timeOfDay % 24000;
  const isDay = timeOfDay >= 0 && timeOfDay < 12500;
  const rawSky = typeof block.skyLight === 'number' ? block.skyLight : (isDay ? 12 : 2);
  return Number(Math.min(1, Math.max(0, (rawSky / 15) * (isDay ? 1.0 : 0.25))).toFixed(2));
}

// (x, z) 주변에서 실제 지표면 블록 찾기. radius>0 이면 주변 반경까지 탐색
function findSurfaceBlock(x, z, refY, radius = 0) {
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let y = refY + 5; y >= refY - 6; y--) {
        const px = x + dx, pz = z + dz;
        const b = bot.blockAt(new Vec3(px, y, pz));
        const above = bot.blockAt(new Vec3(px, y + 1, pz));
        if (b && b.boundingBox === 'block' && above && above.name === 'air') {
          return b;
        }
      }
    }
  }
  return null;
}

async function moveToNear(x, y, z, range = 2, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      bot.pathfinder.setGoal(null);
      resolve(false);
    }, timeoutMs);

    const onReached = () => {
      clearTimeout(timer);
      bot.removeListener('path_update', onPathUpdate);
      resolve(true);
    };

    const onPathUpdate = (r) => {
      if (r.status === 'noPath' || r.status === 'timeout') {
        clearTimeout(timer);
        bot.removeListener('goal_reached', onReached);
        bot.pathfinder.setGoal(null);
        resolve(false);
      }
    };

    bot.once('goal_reached', onReached);
    bot.on('path_update', onPathUpdate);
    bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, range));
  });
}

// ============================================================================
// 6. 행동 구현
// ============================================================================

// A. 자원 확보 → /give 즉시 지급
async function actGatherBlocks(count = 4, emotionName = '반추적 혼돈') {
  const mat = pickMaterial(emotionName);
  await giveItem(mat, Math.min(64, count * 16));
}

// B. 식사 (서바이벌 유지 — 배고픔의 의미)
async function actEatFood() {
  let foods = getFoodItems();
  if (foods.length === 0) {
    await giveItem('cooked_beef', 4);
    await sleep(300);
    foods = getFoodItems();
  }
  if (foods.length === 0) return false;
  try {
    await bot.equip(foods[0], 'hand');
    await bot.consume();
    return true;
  } catch (_) { return false; }
}

// C. 수직 기둥 → /fill
async function actBuildMonolith(intensity, emotionName = '고독감') {
  const height = Math.max(2, Math.min(10, Math.round(intensity) + 2));
  const base = bot.entity.position.floored();
  const tx = base.x + Math.floor(Math.random() * 7) - 3;
  const tz = base.z + Math.floor(Math.random() * 7) - 3;
  const surface = findSurfaceBlock(tx, tz, base.y, 1);
  if (!surface) { bot.chat('[...] 지을 땅이 없다.'); return; }

  const mat = pickMaterial(emotionName);
  const x = surface.position.x, z = surface.position.z;
  const y1 = surface.position.y + 1;
  const y2 = y1 + height - 1;

  await moveToNear(x, surface.position.y + 1, z, 3, 5000);
  await fillBlocks(x, y1, z, x, y2, z, mat);

  for (let i = 0; i < height; i++) {
    sensoryBuffer.placedBlocks.push(new Vec3(x, y1 + i, z));
    if (sensoryBuffer.placedBlocks.length > 60) sensoryBuffer.placedBlocks.shift();
  }
  bot.chat(`[${emotionName}] ${mat} ${height}층을 세웠다.`);
  await updateSpawnPoint();
}

// D. 고치 → 주변 링 /setblock
async function actBuildCocoon(intensity, emotionName = '불안') {
  const mat = pickMaterial(emotionName);
  const wallCount = Math.max(3, Math.min(8, Math.round(intensity)));
  const center = bot.entity.position.floored();
  const ring = [[2,0],[-2,0],[0,2],[0,-2],[2,1],[-2,-1],[1,2],[-1,-2]];

  let placed = 0;
  for (const [dx, dz] of ring) {
    if (placed >= wallCount) break;
    const surf = findSurfaceBlock(center.x + dx, center.z + dz, center.y, 1);
    if (!surf) continue;
    const x = surf.position.x, y = surf.position.y + 1, z = surf.position.z;
    await setBlock(x, y, z, mat);
    sensoryBuffer.placedBlocks.push(new Vec3(x, y, z));
    if (sensoryBuffer.placedBlocks.length > 60) sensoryBuffer.placedBlocks.shift();
    placed += 1;
  }
  bot.chat(`[${emotionName}] ${mat}로 ${placed}개의 벽을 세웠다.`);
  await updateSpawnPoint();
}

// E. 흔적 흩뿌리기
async function actScatterTrace(intensity, emotionName = '절망') {
  const mat = pickMaterial(emotionName);
  const drops = Math.max(2, Math.min(5, Math.round(intensity)));
  const center = bot.entity.position.floored();

  let placed = 0;
  for (let i = 0; i < drops; i++) {
    const rx = center.x + Math.floor(Math.random() * 9) - 4;
    const rz = center.z + Math.floor(Math.random() * 9) - 4;
    const surf = findSurfaceBlock(rx, rz, center.y, 1);
    if (!surf) continue;
    const x = surf.position.x, y = surf.position.y + 1, z = surf.position.z;
    await setBlock(x, y, z, mat);
    sensoryBuffer.placedBlocks.push(new Vec3(x, y, z));
    if (sensoryBuffer.placedBlocks.length > 60) sensoryBuffer.placedBlocks.shift();
    placed += 1;
  }
  bot.chat(`[${emotionName}] ${placed}개의 흔적을 남겼다.`);
}

// F. 붕괴 → 자기가 쌓은 것 철거 + 도망
async function actPushAwayCollapse() {
  for (let i = 0; i < 2; i++) {
    const pos = sensoryBuffer.placedBlocks.pop();
    if (!pos) break;
    await clearBlock(pos.x, pos.y, pos.z);
  }
  bot.chat('[...] 내가 쌓은 것들을 무너뜨렸다.');

  const player = getNearestPlayerInfo();
  const me = bot.entity.position.floored();
  if (player) {
    const dx = me.x - player.position.x;
    const dz = me.z - player.position.z;
    const norm = Math.hypot(dx, dz) || 1;
    const fx = Math.round(me.x + (dx / norm) * 14);
    const fz = Math.round(me.z + (dz / norm) * 14);
    await moveToNear(fx, me.y, fz, 2, 7000);
  }
}

// G. 접근·매달리기 (5단계 미완의 욕구 U / 외로움 L 해소 시도)
async function actApproachCling() {
  const player = getNearestPlayerInfo();
  if (!player) {
    const me = bot.entity.position.floored();
    const wx = me.x + Math.floor(Math.random() * 15) - 7;
    const wz = me.z + Math.floor(Math.random() * 15) - 7;
    const surf = findSurfaceBlock(wx, wz, me.y);
    await moveToNear(wx, surf ? surf.position.y + 1 : me.y, wz, 2, 6000);
    return;
  }
  bot.chat(`[접근] ${player.username}에게 다가간다. (${player.distance}m)`);
  await moveToNear(player.position.x, player.position.y, player.position.z, 2, 7000);
}

// H. 햇빛 탐색 (세로토닌 회복 / 고지대 이동)
async function actSeekSunlight() {
  const me = bot.entity.position.floored();
  let bestPos = null;
  let bestScore = -Infinity;

  for (let i = 0; i < 10; i++) {
    const tx = me.x + Math.floor(Math.random() * 17) - 8;
    const tz = me.z + Math.floor(Math.random() * 17) - 8;
    const surf = findSurfaceBlock(tx, tz, me.y);
    if (!surf) continue;
    const above = bot.blockAt(surf.position.offset(0, 1, 0));
    const sky = above && typeof above.skyLight === 'number' ? above.skyLight : 0;
    const score = sky * 2 + (surf.position.y - me.y);
    if (score > bestScore) { bestScore = score; bestPos = surf.position.offset(0, 1, 0); }
  }

  if (bestPos) await moveToNear(bestPos.x, bestPos.y, bestPos.z, 2, 7000);
}

// ============================================================================
// 7. HTTP API
// ============================================================================
app.get('/sense', (req, res) => {
  if (!bot.entity) {
    return res.status(503).json({ ready: false, status: 'Bot not spawned' });
  }

  const player = getNearestPlayerInfo();
  const placeables = getPlaceableInventoryItems();
  const totalBlocks = placeables.reduce((acc, item) => acc + item.count, 0);
  const foods = getFoodItems();

  const payload = {
    ready: true,
    busy: isBusy,
    health: Number((bot.health ?? 20).toFixed(1)),
    food: Number((bot.food ?? 20).toFixed(1)),
    position: bot.entity.position.floored(),
    sky_light: getSkyLightLevel(),
    nearest_player: player,
    recent_hurt_count: sensoryBuffer.recentHurtCount,
    building_blocks_count: totalBlocks,
    has_food: foods.length > 0,
    placed_blocks_count: sensoryBuffer.placedBlocks.length,
    last_action_status: sensoryBuffer.lastActionStatus
  };

  sensoryBuffer.recentHurtCount = 0;
  res.json(payload);
});

app.post('/act', async (req, res) => {
  const { new_lore, action_type, emotion_name, intensity = 3 } = req.body;
  if (!bot.entity) return res.status(503).json({ status: 'Bot not spawned' });
  if (isBusy) return res.status(202).json({ status: 'Busy executing previous action' });

  isBusy = true;
  sensoryBuffer.lastActionStatus = `running:${action_type}`;
  console.log(`[행동 구현] 감정: ${emotion_name} | 행동: ${action_type} | 강도: ${intensity}`);

  if (new_lore) {
    const cleanText = `[${emotion_name || '내면'}] ${new_lore}`.slice(0, 95);
    bot.chat(cleanText);
  }

  res.json({ status: 'Accepted', action_type });

  try {
    if (action_type === 'EAT_FOOD')                await actEatFood();
    else if (action_type === 'GATHER_BLOCKS')      await actGatherBlocks(Math.max(3, Math.min(6, intensity)), emotion_name);
    else if (action_type === 'BUILD_MONOLITH')     await actBuildMonolith(intensity, emotion_name);
    else if (action_type === 'BUILD_COCOON')       await actBuildCocoon(intensity, emotion_name);
    else if (action_type === 'SCATTER_TRACE')      await actScatterTrace(intensity, emotion_name);
    else if (action_type === 'PUSH_AWAY_COLLAPSE') await actPushAwayCollapse();
    else if (action_type === 'APPROACH_CLING')     await actApproachCling();
    else if (action_type === 'SEEK_SUNLIGHT')      await actSeekSunlight();
    sensoryBuffer.lastActionStatus = `done:${action_type}`;
  } catch (err) {
    console.error('[행동 실행 오류]', err.message);
    sensoryBuffer.lastActionStatus = `error:${action_type}`;
  } finally {
    isBusy = false;
  }
});

app.listen(3000, () => {
  console.log('>>> [신체 서버] 포트 3000에서 brain.py의 감각 요청 및 행동 명령 대기 중...');
});
