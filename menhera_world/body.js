const express = require('express');
const mineflayer = require('mineflayer');
const app = express();
app.use(express.json());

// 마인크래프트 로컬 서버(1.20.4 권장, 오프라인 모드) 접속
const bot = mineflayer.createBot({
  host: 'localhost',
  port: 64231,
  username: 'Menhera_Core',
  version: '1.20.4' // 사용 중인 서버 버전에 맞게 수정 가능
});

bot.on('spawn', () => {
  console.log('>>> [신체] Menhera_Core가 공허한 세계에 눈을 떴습니다.');
  bot.chat('/gamemode creative');
});

// 명령어 스팸 방지용 딜레이 함수
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.post('/act', async (req, res) => {
  const { new_lore, action_type, block_type, intensity } = req.body;
  if (!bot.entity) return res.status(503).send({ status: 'Bot not spawned' });

  const pos = bot.entity.position.floored();
  // AI가 조금씩 이동하며 세계를 확장하도록 무작위 오프셋 부여
  const offsetX = Math.floor(Math.random() * 11) - 5;
  const offsetZ = Math.floor(Math.random() * 11) - 5;
  const targetX = pos.x + offsetX;
  const targetZ = pos.z + offsetZ;

  console.log(`[행동 구현] 유형: ${action_type} | 블록: ${block_type} | 강도: ${intensity}`);

  try {
    if (action_type === 'BUILD_MONOLITH') {
      // 집착: /fill 명령어로 한 번에 기형적인 탑 생성 (스팸 퇴장 방지)
      const height = Math.max(3, intensity);
      bot.chat(`/fill ${targetX} ${pos.y} ${targetZ} ${targetX} ${pos.y + height} ${targetZ} minecraft:${block_type}`);
      await sleep(150);

      // 탑 앞에 자신의 직관(세계의 법칙)이 적힌 표지판 설치 (1.20~1.20.4 문법)
      const line1 = (new_lore || '').slice(0, 15).replace(/"/g, '');
      const line2 = (new_lore || '').slice(15, 30).replace(/"/g, '');
      bot.chat(`/setblock ${targetX - 1} ${pos.y} ${targetZ} minecraft:oak_sign[rotation=4]{front_text:{messages:['"${line1}"','"${line2}"','""','""']}}`);
    
    } else if (action_type === 'SCATTER_WEB') {
      // 불안: 주변에 거미줄이나 붉은 횃불을 흩뿌림
      for (let i = 0; i < Math.min(5, intensity); i++) {
        const rx = targetX + Math.floor(Math.random() * 6) - 3;
        const rz = targetZ + Math.floor(Math.random() * 6) - 3;
        bot.chat(`/setblock ${rx} ${pos.y} ${rz} minecraft:cobweb`);
        await sleep(100);
      }

    } else if (action_type === 'COLLAPSE_TNT') {
      // 붕괴: 임계점 돌파 시 TNT 소환 및 즉시 점화
      bot.chat(`/say [임계점 붕괴] ${new_lore}`);
      await sleep(100);
      bot.chat(`/summon minecraft:tnt ${targetX} ${pos.y + 2} ${targetZ} {Fuse:40}`);
    }

    // 다음 사고를 위해 봇이 해당 위치 근처로 텔레포트(배회 효과)
    await sleep(200);
    bot.chat(`/tp @s ${targetX} ${pos.y} ${targetZ - 2}`);

  } catch (err) {
    console.error('명령 실행 중 오류:', err);
  }

  res.send({ status: 'Manifested' });
});

app.listen(3000, () => console.log('>>> [신체 서버] 포트 3000에서 두뇌의 명령 대기 중...'));
