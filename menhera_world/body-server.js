const express = require('express');
const mineflayer = require('mineflayer');

const app = express();
app.use(express.json());

// 1.20.4 Superflat 기준 바닥 높이 (일반 평지 맵이면 -60, 구버전이면 4로 수정)
const BASE_Y = -60;
const WORLD_ORIGIN = { x: 0, z: 0 };

// 봇 1: 자아 (Menhera_Core)
const selfBot = mineflayer.createBot({
  host: 'localhost',
  port: 25565,
  username: 'Menhera_Core',
  version: '1.20.4',
});

// 봇 2: 타자 (Other_Core)
const otherBot = mineflayer.createBot({
  host: 'localhost',
  port: 25565,
  username: 'Other_Core',
  version: '1.20.4',
});

let ready = { self: false, other: false };

selfBot.on('spawn', () => {
  ready.self = true;
  console.log('>>> [자아] Menhera_Core 스폰 완료');
  selfBot.chat('/gamemode creative');
  selfBot.chat(`/tp Menhera_Core ${WORLD_ORIGIN.x} ${BASE_Y} ${WORLD_ORIGIN.z}`);
  // 가시덤불 구역(고통)과 먹이 구역(생존) 초기 세팅
  selfBot.chat(`/fill ${WORLD_ORIGIN.x - 6} ${BASE_Y} ${WORLD_ORIGIN.z - 6} ${WORLD_ORIGIN.x - 4} ${BASE_Y} ${WORLD_ORIGIN.z - 4} minecraft:sweet_berry_bush[age=3]`);
  selfBot.chat(`/setblock ${WORLD_ORIGIN.x + 6} ${BASE_Y - 1} ${WORLD_ORIGIN.z + 6} minecraft:gold_block`);
});

otherBot.on('spawn', () => {
  ready.other = true;
  console.log('>>> [타자] Other_Core 스폰 완료');
  otherBot.chat('/gamemode creative');
  otherBot.chat(`/tp Other_Core ${WORLD_ORIGIN.x + 3} ${BASE_Y} ${WORLD_ORIGIN.z}`);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1.20.4 안전한 표지판 SNBT 생성 (한글/특수문자 파싱 오류 방지)
function buildSignCommand(x, y, z, text) {
  const clean = (text || '').replace(/[\r\n]/g, ' ').trim();
  const l1 = JSON.stringify({ text: clean.slice(0, 14) });
  const l2 = JSON.stringify({ text: clean.slice(14, 28) });
  const empty = JSON.stringify({ text: '' });
  // 단일 따옴표 내부 이스케이프 처리
  const esc = (s) => s.replace(/'/g, "\\'");
  return `/setblock ${x} ${y} ${z} minecraft:oak_sign[rotation=0]{front_text:{messages:['${esc(l1)}','${esc(l2)}','${esc(empty)}','${esc(empty)}']}}`;
}

// 명령 큐 (동시 실행으로 인한 스팸 킥 방지)
const actionQueue = [];
let processing = false;

async function processQueue() {
  if (processing) return;
  processing = true;
  while (actionQueue.length > 0) {
    const task = actionQueue.shift();
    try {
      await task();
    } catch (err) {
      console.error('[실행 오류]', err);
    }
    await sleep(180);
  }
  processing = false;
}

// 1) RL 직관 행동 엔드포인트 (즉시 202 반환)
app.post('/act', (req, res) => {
  if (!ready.self || !ready.other) {
    return res.status(503).send({ status: 'Bots not ready' });
  }
  const { action, trust, cooldown, neuron_ratio, neuron_died } = req.body;
  res.status(202).send({ status: 'Queued' });

  actionQueue.push(async () => {
    const sPos = selfBot.entity.position.floored();
    const oPos = otherBot.entity.position.floored();

    if (action === 'APPROACH') {
      if (cooldown > 0) {
        // 단절 중에는 다가가려 해도 타자가 거리를 유지함
        selfBot.chat(`/particle minecraft:smoke ${sPos.x} ${BASE_Y + 1} ${sPos.z} 0.3 0.5 0.3 0.01 10`);
      } else {
        // 타자 바로 옆 칸으로 밀착
        selfBot.chat(`/tp Menhera_Core ${oPos.x - 1} ${BASE_Y} ${oPos.z}`);
        selfBot.chat(`/particle minecraft:heart ${oPos.x} ${BASE_Y + 2} ${oPos.z} 0.4 0.4 0.4 0.01 3`);
      }

    } else if (action === 'PUSH') {
      // 타자와의 사이에 우는 흑요석 벽 생성 + 단절 쿨타임에 비례해 타자 후퇴
      const retreatDist = Math.min(25, Math.max(4, Math.floor(cooldown / 8)));
      const wallX = Math.floor((sPos.x + oPos.x) / 2);
      selfBot.chat(`/fill ${wallX} ${BASE_Y} ${oPos.z - 1} ${wallX} ${BASE_Y + 2} ${oPos.z + 1} minecraft:crying_obsidian`);
      await sleep(120);
      selfBot.chat(`/tp Other_Core ${oPos.x + retreatDist} ${BASE_Y} ${oPos.z}`);
      selfBot.chat(`/particle minecraft:angry_villager ${oPos.x} ${BASE_Y + 2} ${oPos.z} 0.3 0.3 0.3 0.01 6`);

    } else if (action === 'THORN') {
      // 관계를 보존(Other_Core 고정)한 채 가시덤불 구역으로 이동해 고통 감수
      selfBot.chat(`/tp Menhera_Core ${WORLD_ORIGIN.x - 5} ${BASE_Y} ${WORLD_ORIGIN.z - 5}`);
      await sleep(100);
      selfBot.chat(`/particle minecraft:crimson_spore ${WORLD_ORIGIN.x - 5} ${BASE_Y + 1} ${WORLD_ORIGIN.z - 5} 0.5 0.5 0.5 0.05 20`);

    } else if (action === 'FORAGE') {
      // 먹이/햇빛 구역으로 이동 (성숙도 유지)
      selfBot.chat(`/tp Menhera_Core ${WORLD_ORIGIN.x + 6} ${BASE_Y} ${WORLD_ORIGIN.z + 6}`);
    }

    // 쿨타임이 0이고 신뢰도가 회복되면 타자가 원점 근처로 서서히 복귀
    if (cooldown === 0 && Math.abs(oPos.x - (WORLD_ORIGIN.x + 3)) > 2) {
      const stepBack = oPos.x > WORLD_ORIGIN.x + 3 ? -2 : 2;
      selfBot.chat(`/tp Other_Core ${oPos.x + stepBack} ${BASE_Y} ${WORLD_ORIGIN.z}`);
    }

    // 뉴런 사멸 시각화: 주변 바닥 침식
    if (neuron_died > 0) {
      const rx = sPos.x + Math.floor(Math.random() * 7) - 3;
      const rz = sPos.z + Math.floor(Math.random() * 7) - 3;
      const block = neuron_ratio < 0.65 ? 'minecraft:air' : 'minecraft:crying_obsidian';
      selfBot.chat(`/setblock ${rx} ${BASE_Y - 1} ${rz} ${block}`);
    }

    // 상단 액션바로 실시간 내부 상태 HUD 표시
    const hud = `신뢰:${trust.toFixed(2)} | 단절:${cooldown} | 뉴런:${Math.round(neuron_ratio * 100)}%`;
    selfBot.chat(`/title @a actionbar ${JSON.stringify({ text: hud })}`);
  });

  processQueue();
});

// 2) LLM 사후 합리화 표지판 각인 엔드포인트
app.post('/lore', (req, res) => {
  if (!ready.self) return res.status(503).send({ status: 'Not ready' });
  const { new_lore, event_tag } = req.body;
  res.status(202).send({ status: 'Lore queued' });

  actionQueue.push(async () => {
    const sPos = selfBot.entity.position.floored();
    const signCmd = buildSignCommand(sPos.x, BASE_Y, sPos.z + 1, new_lore);
    selfBot.chat(signCmd);
    await sleep(100);
    selfBot.chat(`/say [${event_tag}] ${new_lore}`);
  });

  processQueue();
});

app.listen(3000, () => console.log('>>> [신체 서버] 포트 3000 대기 중 (2-Bot 모드)'));
