/**
 * body.js — 서바이벌 모드 일반맵 전용 멘헤라 AI 신체(Embodiment) 서버
 *
 * 필요 패키지 설치:
 *   npm install express mineflayer mineflayer-pathfinder minecraft-data vec3
 *
 * 특징:
 * - OP 치트(/gamemode, /fill, /setblock, /tp, /summon)를 전혀 사용하지 않고
 *   순수 서바이벌 모드 + 굴곡 있는 일반 지형에서 이동·채굴·건축·식사·접촉/회피를 수행합니다.
 * - GET  /sense : 체력, 배고픔, 햇빛(세로토닌 원천), 플레이어 거리(외로움/충동), 고통 횟수, 인벤토리 반환
 * - POST /act   : brain.py가 플루칙 역합성 + 1~5단계 상태 모델로 결정한 3D 창작/행동 실행
 */

const express = require('express');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');

const app = express();
app.use(express.json());

// ============================================================================
// 1. 마인크래프트 서바이벌 서버 접속 설정
// ============================================================================
const BOT_CONFIG = {
  host: 'localhost',
  port: 25565,
  username: 'Menhera_Core',
  version: '1.20.4' // 사용 중인 서버 버전에 맞게 수정
};

const bot = mineflayer.createBot(BOT_CONFIG);
bot.loadPlugin(pathfinder);

let mcData = null;
let defaultMovements = null;
let isBusy = false;

// 1~5단계 실험 보고서와 연동되는 감각 버퍼
const sensoryBuffer = {
  recentHurtCount: 0,
  lastHealth: 20,
  placedBlocks: [], // 자신이 쌓은 블록 좌표 기록 (붕괴/파괴 행동 시 활용)
  lastActionStatus: 'idle'
};

// 서바이벌에서 채굴·건축 재료로 우선 활용할 일반 지형 블록 목록
const GATHERABLE_BLOCKS = [
  'dirt', 'grass_block', 'cobblestone', 'stone', 'sand', 'gravel',
  'oak_log', 'birch_log', 'spruce_log', 'oak_planks', 'sandstone', 'deepslate'
];

// 인벤토리에서 건축 재료로 설치할 수 있는 블록 키워드 (도구·음식 제외)
const NON_PLACEABLE_KEYWORDS = [
  'sword', 'pickaxe', 'axe', 'shovel', 'hoe', 'bow', 'arrow', 'apple',
  'bread', 'beef', 'porkchop', 'chicken', 'mutton', 'cod', 'salmon',
  'carrot', 'potato', 'melon', 'berry', 'stew', 'soup', 'bucket',
  'helmet', 'chestplate', 'leggings', 'boots', 'shield', 'stick', 'coal',
  'raw_', 'ingot', 'nugget', 'seed', 'bone', 'string', 'feather', 'leather'
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// 2. 봇 이벤트 & 감각 수집
// ============================================================================
bot.on('spawn', () => {
  mcData = require('minecraft-data')(bot.version);
  defaultMovements = new Movements(bot, mcData);
  defaultMovements.canDig = true;
  defaultMovements.allow1by1towers = true;
  defaultMovements.scafoldingBlocks = []; // 필요 시 인벤토리 블록으로 자동 보충
  bot.pathfinder.setMovements(defaultMovements);

  sensoryBuffer.lastHealth = bot.health ?? 20;
  console.log('>>> [신체] Menhera_Core가 서바이벌 일반 지형에 눈을 떴습니다.');
});

bot.on('health', () => {
  const cur = bot.health ?? 20;
  if (cur < sensoryBuffer.lastHealth) {
    sensoryBuffer.recentHurtCount += 1;
  }
  sensoryBuffer.lastHealth = cur;
});

bot.on('death', () => {
  sensoryBuffer.recentHurtCount += 3;
  isBusy = false;
  console.log('>>> [신체] 사망 발생 — 리스폰 대기 중');
});

bot.on('kicked', (reason) => console.error('[신체 퇴장]', reason));
bot.on('error', (err) => console.error('[신체 오류]', err));

// ============================================================================
// 3. 서바이벌 지형·인벤토리 유틸리티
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
  // 낮 시간대 + 하늘 노출도 조합 (0.0 ~ 1.0)
  const timeOfDay = bot.time.timeOfDay % 24000;
  const isDay = timeOfDay >= 0 && timeOfDay < 12500;
  const rawSky = typeof block.skyLight === 'number' ? block.skyLight : (isDay ? 12 : 2);
  return Number(Math.min(1, Math.max(0, (rawSky / 15) * (isDay ? 1.0 : 0.25))).toFixed(2));
}

// 일반 지형에서 (x, z) 좌표의 실제 지표면 블록 찾기
function findSurfaceBlock(x, z, refY) {
  for (let y = refY + 5; y >= refY - 6; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    const above = bot.blockAt(new Vec3(x, y + 1, z));
    if (b && b.boundingBox === 'block' && above && above.name === 'air') {
      return b;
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

async function equipAnyBuildingBlock() {
  const items = getPlaceableInventoryItems();
  if (items.length === 0) return null;
  // 수량이 가장 많은 블록을 우선 선택
  items.sort((a, b) => b.count - a.count);
  await bot.equip(items[0], 'hand');
  return items[0];
}

async function safePlaceOn(referenceBlock, faceVector = new Vec3(0, 1, 0)) {
  const item = await equipAnyBuildingBlock();
  if (!item || !referenceBlock) return false;

  try {
    await bot.placeBlock(referenceBlock, faceVector);
    const placedPos = referenceBlock.position.plus(faceVector);
    sensoryBuffer.placedBlocks.push(placedPos);
    if (sensoryBuffer.placedBlocks.length > 60) {
      sensoryBuffer.placedBlocks.shift();
    }
    return true;
  } catch (err) {
    return false;
  }
}

// ============================================================================
// 4. 서바이벌 행동 구현체 (창발적 3D 표현)
// ============================================================================

// A. 자원 채굴 (서바이벌에서 건축 재료를 직접 확보)
async function actGatherBlocks(count = 4) {
  if (!mcData) return;
  const blockIds = GATHERABLE_BLOCKS
    .map((name) => mcData.blocksByName[name]?.id)
    .filter(Boolean);

  const targets = bot.findBlocks({
    matching: blockIds,
    maxDistance: 14,
    count: Math.min(8, count + 2)
  });

  let mined = 0;
  for (const pos of targets) {
    if (mined >= count) break;
    const block = bot.blockAt(pos);
    if (!block || !bot.canDigBlock(block)) continue;
    // 발밑 바로 아래 블록은 낙사 방지를 위해 제외
    if (pos.equals(bot.entity.position.floored().offset(0, -1, 0))) continue;

    const reached = await moveToNear(pos.x, pos.y, pos.z, 3, 5000);
    if (!reached) continue;

    try {
      await bot.dig(block);
      mined += 1;
      await sleep(250);
    } catch (_) {
      // 채굴 실패 시 다음 블록으로 진행
    }
  }
}

// B. 서바이벌 식사 (배고픔 관리)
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

// C. 기형적 탑 쌓기 (집착 / 경계 / 고독감 → 수직적 랜드마크 생성)
async function actBuildMonolith(intensity) {
  const height = Math.max(2, Math.min(6, Math.round(intensity)));
  const totalBlocks = getPlaceableInventoryItems().reduce((s, i) => s + i.count, 0);
  if (totalBlocks < height) {
    await actGatherBlocks(height - totalBlocks + 2);
  }

  const base = bot.entity.position.floored();
  const tx = base.x + Math.floor(Math.random() * 7) - 3;
  const tz = base.z + Math.floor(Math.random() * 7) - 3;
  const surface = findSurfaceBlock(tx, tz, base.y);
  if (!surface) return;

  await moveToNear(surface.position.x, surface.position.y + 1, surface.position.z, 2, 6000);

  let currentRef = surface;
  for (let i = 0; i < height; i++) {
    const ok = await safePlaceOn(currentRef, new Vec3(0, 1, 0));
    if (!ok) break;
    const nextPos = currentRef.position.offset(0, 1, 0);
    await sleep(180);
    currentRef = bot.blockAt(nextPos);
    if (!currentRef) break;
  }
}

// D. 폐쇄적 방어벽 / 고치 건축 (불안 / 공포 / 고독욕 / 반추)
async function actBuildCocoon(intensity) {
  const wallCount = Math.max(3, Math.min(8, Math.round(intensity)));
  const totalBlocks = getPlaceableInventoryItems().reduce((s, i) => s + i.count, 0);
  if (totalBlocks < wallCount) {
    await actGatherBlocks(wallCount - totalBlocks + 2);
  }

  const center = bot.entity.position.floored();
  // 자기 주변 2칸 반경에 불규칙한 울타리/벽을 쌓아 외부와 단절
  const ringOffsets = [
    [2, 0], [-2, 0], [0, 2], [0, -2],
    [2, 1], [-2, -1], [1, 2], [-1, -2]
  ];

  let placed = 0;
  for (const [dx, dz] of ringOffsets) {
    if (placed >= wallCount) break;
    const surf = findSurfaceBlock(center.x + dx, center.z + dz, center.y);
    if (!surf) continue;
    if (await safePlaceOn(surf, new Vec3(0, 1, 0))) {
      placed += 1;
      await sleep(160);
    }
  }
}

// E. 흔적 흩뿌리기 (슬픔 / 비탄 / 인정 욕구 → 배회하며 불규칙한 표식 배치)
async function actScatterTrace(intensity) {
  const drops = Math.max(2, Math.min(5, Math.round(intensity)));
  const totalBlocks = getPlaceableInventoryItems().reduce((s, i) => s + i.count, 0);
  if (totalBlocks < drops) {
    await actGatherBlocks(drops + 1);
  }

  for (let i = 0; i < drops; i++) {
    const cur = bot.entity.position.floored();
    const rx = cur.x + Math.floor(Math.random() * 9) - 4;
    const rz = cur.z + Math.floor(Math.random() * 9) - 4;
    const surf = findSurfaceBlock(rx, rz, cur.y);
    if (!surf) continue;

    await moveToNear(surf.position.x, surf.position.y + 1, surf.position.z, 2, 5000);
    await safePlaceOn(surf, new Vec3(0, 1, 0));
    await sleep(200);
  }
}

// F. 밀어내기 & 자기 파괴적 해체 (4단계 충동 폭발 / 공격성·질투·붕괴)
async function actPushAwayCollapse() {
  // 1) 자신이 세웠던 블록 중 최근 것 1~2개를 직접 부수며 붕괴 표현
  for (let i = 0; i < 2; i++) {
    const pos = sensoryBuffer.placedBlocks.pop();
    if (!pos) break;
    const blk = bot.blockAt(pos);
    if (blk && blk.name !== 'air' && bot.canDigBlock(blk)) {
      await moveToNear(pos.x, pos.y, pos.z, 3, 4000);
      try {
        await bot.dig(blk);
      } catch (_) {}
    }
  }

  // 2) 가장 가까운 플레이어 반대 방향으로 도망(단절)
  const player = getNearestPlayerInfo();
  const me = bot.entity.position.floored();
  if (player) {
    const dx = me.x - player.position.x;
    const dz = me.z - player.position.z;
    const norm = Math.hypot(dx, dz) || 1;
    const fx = Math.round(me.x + (dx / norm) * 14);
    const fz = Math.round(me.z + (dz / norm) * 14);
    const surf = findSurfaceBlock(fx, fz, me.y);
    await moveToNear(fx, surf ? surf.position.y + 1 : me.y, fz, 2, 7000);
  }
}

// G. 접근 · 매달리기 (5단계 미완의 욕구 U / 외로움 L 해소 시도)
async function actApproachCling() {
  const player = getNearestPlayerInfo();
  if (!player) {
    // 플레이어가 없으면 주변을 서성이며 탐색
    const me = bot.entity.position.floored();
    const wx = me.x + Math.floor(Math.random() * 15) - 7;
    const wz = me.z + Math.floor(Math.random() * 15) - 7;
    const surf = findSurfaceBlock(wx, wz, me.y);
    await moveToNear(wx, surf ? surf.position.y + 1 : me.y, wz, 2, 6000);
    return;
  }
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
    if (score > bestScore) {
      bestScore = score;
      bestPos = surf.position.offset(0, 1, 0);
    }
  }

  if (bestPos) {
    await moveToNear(bestPos.x, bestPos.y, bestPos.z, 2, 7000);
  }
}

// ============================================================================
// 5. HTTP API (brain.py <-> body.js 양방향 통신)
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

  // 읽고 난 고통 카운터 초기화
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

  // OP 명령어(/say) 대신 일반 서바이벌 채팅으로 내면 법칙 발화
  if (new_lore) {
    const cleanText = `[${emotion_name || '내면'}] ${new_lore}`.slice(0, 95);
    bot.chat(cleanText);
  }

  // 비동기 실행 (HTTP 타임아웃 방지)
  res.json({ status: 'Accepted', action_type });

  try {
    if (action_type === 'EAT_FOOD') {
      await actEatFood();
    } else if (action_type === 'GATHER_BLOCKS') {
      await actGatherBlocks(Math.max(3, Math.min(6, intensity)));
    } else if (action_type === 'BUILD_MONOLITH') {
      await actBuildMonolith(intensity);
    } else if (action_type === 'BUILD_COCOON') {
      await actBuildCocoon(intensity);
    } else if (action_type === 'SCATTER_TRACE') {
      await actScatterTrace(intensity);
    } else if (action_type === 'PUSH_AWAY_COLLAPSE') {
      await actPushAwayCollapse();
    } else if (action_type === 'APPROACH_CLING') {
      await actApproachCling();
    } else if (action_type === 'SEEK_SUNLIGHT') {
      await actSeekSunlight();
    }
    sensoryBuffer.lastActionStatus = `done:${action_type}`;
  } catch (err) {
    console.error('[행동 실행 오류]', err.message);
    sensoryBuffer.lastActionStatus = `error:${action_type}`;
  } finally {
    isBusy = false;
  }
});

app.listen(3000, () => {
  console.log('>>> [서바이벌 신체 서버] 포트 3000에서 brain.py의 감각 요청 및 행동 명령 대기 중...');
});
