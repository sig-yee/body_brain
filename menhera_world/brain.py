"""
brain.py — 감정을 느끼고, 공간에 표현하고, 남겨진 공간을 다시 감각하는 두뇌

파이프라인 (닫힌 루프):
1. 감각 수집 (GET /sense): 체력, 배고픔, 하늘빛, 인공조명, 날씨, 고통, 플레이어
2. 감정 역학 (dt 기반): 외로움 L, 충동 I, 미완의 욕구 U, 망각 공포 kappa, 세로토닌
3. 공간 되감각(reverb): 자기가 남긴 조형물을 다시 걸어본 결과(last_revisit)가
   감정을 되돌려 비틴다. 어두운 벽 안은 공포를, 높은 여백은 숭고나 위축을 되살린다.
4. 플루칙 8대 1차 감정 역합성 + 공간 문법(verticality/enclosure/excavation/chaos/obsession)
5. 몸의 선택: 감정이 임계를 넘으면 꿈 몸(OP, 물리 법칙 초월), 아니면 깬 몸(생존 물리)
6. Ollama(qwen2.5:3b)가 감정 + 되감각 기억으로 복셀 연산과 새로운 법칙(new_lore)을 창조
7. body.js(POST /express)로 전달. 일정량 쌓이면 REVISIT 으로 다시 1번으로 돌아간다.
"""

import json
import math
import os
import random
import time

import requests

BODY_URL = "http://localhost:3000"
OLLAMA_URL = "http://localhost:11434/api/generate"
OLLAMA_MODEL = "qwen2.5:3b"
STATE_FILE = "world_lore_spatial_loop.json"

# ============================================================================
# 1. 상태 초기화 및 저장
# ============================================================================
DEFAULT_STATE = {
    "step": 0,
    "serotonin": 0.35,      # 햇빛·접촉 보상 vs 배고픔·고통·어둠
    "loneliness": 0.50,     # 단절 시 상승
    "impulse": 0.18,        # 접촉 중 축적되는 파괴·밀어내기 충동
    "unfulfilled_u": 0.30,  # 막힌 욕구: 반추·집착적 반복 조형
    "kappa": 1.5,           # 망각 공포 계수
    "push_cooldown": 0,
    "seen_revisits": 0,        # 두뇌가 마지막으로 읽은 재감각 횟수
    "revisited_at_count": 0,   # 마지막 재감각 당시의 흔적 수
    "last_revisit_step": -99,
    "last_felt_space": None,   # 마지막 되감각(공간이 되돌려준 감정), 잔상으로 감쇠
    "world_lore": [
        "빈 공간은 나를 외면한 시선의 흔적이다.",
        "높이 솟은 모서리만이 흔들리는 마음을 붙든다.",
        "안으로 닫힌 벽은 버려지기 전에 내가 먼저 그은 경계다."
    ]
}

FELT_ZERO = {"darkness": 0.0, "enclosure": 0.0, "headroom": 0.5, "gloom": 0.0}


def load_state():
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            for k, v in DEFAULT_STATE.items():
                data.setdefault(k, v)
            return data
    return json.loads(json.dumps(DEFAULT_STATE))


def save_state(state):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)


# ============================================================================
# 2. 감정 역학 (dt 기반: 모든 계수는 초당 변화율)
# ============================================================================
def update_emotional_body(state, sense, dt):
    state["step"] += 1

    health = sense.get("health", 20.0)
    food = sense.get("food", 20.0)
    sky_light = sense.get("sky_light", 0.5)
    block_light = sense.get("block_light", 0.0)
    hurt_count = sense.get("recent_hurt_count", 0)
    player = sense.get("nearest_player")
    raining = sense.get("raining", False)

    in_contact = player is not None and player["distance"] <= 4.5
    hunger_ratio = max(0.0, (20.0 - food) / 20.0)

    # 세로토닌: 빛(하늘+인공)과 접촉은 올리고, 배고픔·고통·비는 내린다
    state["serotonin"] += (
        (0.005 * sky_light + 0.002 * block_light) * dt
        - 0.006 * hunger_ratio * dt
        - 0.12 * hurt_count
        - (0.003 * dt if raining else 0.0)
    )
    if in_contact:
        state["serotonin"] += 0.007 * dt

    # 외로움과 충동
    reunion_reward = 0.0
    if in_contact:
        state["loneliness"] -= 0.03 * dt
        state["impulse"] += 0.018 * dt
        reunion_reward = state["unfulfilled_u"]  # 재회는 쌓인 결핍을 한 번에 보상
        state["unfulfilled_u"] = 0.0
    else:
        state["loneliness"] += 0.008 * dt
        state["impulse"] = max(0.0, state["impulse"] - 0.006 * dt)

        block_level = 1.0 if state["push_cooldown"] > 0 else 0.5
        u = state["unfulfilled_u"]
        du = (0.011 * state["loneliness"] * block_level - 0.006 * u + state["kappa"] * 0.006 * u) * dt
        state["unfulfilled_u"] = u + du

    if state["push_cooldown"] > 0:
        state["push_cooldown"] -= 1

    for key in ("serotonin", "loneliness", "impulse", "unfulfilled_u"):
        state[key] = round(min(1.0, max(0.0, state[key])), 3)

    return {
        "in_contact": in_contact,
        "hunger_ratio": hunger_ratio,
        "health_ratio": health / 20.0,
        "hurt_count": hurt_count,
        "reunion_reward": reunion_reward,
        "is_collapse": state["impulse"] > 0.78 or (state["unfulfilled_u"] > 0.88 and state["loneliness"] > 0.75),
    }


# ============================================================================
# 3. 공간 되감각(reverb): 남겨진 공간이 다시 감정을 비튼다 (루프 닫기)
# ============================================================================
def sense_space(state, sense):
    per = sense.get("last_revisit")

    if per and sense.get("revisit_count", 0) > state["seen_revisits"]:
        # 새 재감각 도착: 한 번만 강하게 반영
        state["seen_revisits"] = sense.get("revisit_count", 0)
        state["last_revisit_step"] = state["step"]
        state["revisited_at_count"] = sense.get("sculpture_blocks_count", 0)

        felt = {
            "darkness": round(1.0 - max(per.get("sky_light", 0), per.get("block_light", 0)), 2),
            "enclosure": round(per.get("enclosure", 0), 2),
            "headroom": round(per.get("headroom", 0.5), 2),
            "gloom": 1.0 if per.get("raining") else 0.0,
        }

        # 공간의 체감이 감정을 되돌려 누른다
        state["serotonin"] -= 0.06 * felt["darkness"] + 0.02 * felt["gloom"]
        state["loneliness"] += 0.05 * felt["darkness"]
        state["unfulfilled_u"] += 0.06 * felt["enclosure"] * felt["darkness"]

        # 높은 여백 아래에 선 즈음: 세로토닌이 있으면 숭고, 없으면 위축
        if felt["headroom"] > 0.75 and state["serotonin"] >= 0.4:
            state["serotonin"] = min(1.0, state["serotonin"] + 0.03)
        elif felt["headroom"] < 0.4:
            state["unfulfilled_u"] = min(1.0, state["unfulfilled_u"] + 0.03)

        state["last_felt_space"] = felt
        print(f"  [되감각] 공간이 돌려준 감정: {felt}")

    elif isinstance(state.get("last_felt_space"), dict):
        # 감정의 잔상: 되감각은 즉시 사라지지 않고 천천히 감쇠한다
        for k in state["last_felt_space"]:
            state["last_felt_space"][k] = round(state["last_felt_space"][k] * 0.93, 3)

    return state.get("last_felt_space") or dict(FELT_ZERO)


# ============================================================================
# 4. 플루칙 역합성 + 공간 문법
# ============================================================================
PLUTCHIK_COMPOUNDS = [
    ("공격성", {"anger", "anticipation"}, "heavy"),
    ("질투", {"fear", "anger"}, "heavy"),
    ("굴욕감", {"disgust", "fear", "anger"}, "heavy"),
    ("고독감", {"sadness", "disgust", "fear"}, "fragile"),
    ("절망", {"fear", "sadness"}, "fragile"),
    ("인정 욕구", {"joy", "fear", "anticipation"}, "organic"),
    ("고독욕", {"joy", "fear", "disgust"}, "heavy"),
    ("우려", {"anticipation", "fear"}, "fragile"),
    ("사랑", {"joy", "trust"}, "organic"),
    ("동경", {"anticipation", "joy", "trust"}, "organic"),
]


def synthesize_emotion_and_spatial_grammar(state, ctx, felt):
    raw = {
        "joy":          state["serotonin"] * 0.7 + ctx["reunion_reward"] * 1.2 + felt["headroom"] * 0.4 * state["serotonin"],
        "trust":        (0.8 if ctx["in_contact"] else 0.15) * state["serotonin"],
        "fear":         state["unfulfilled_u"] * 0.8 + (1.0 - ctx["health_ratio"]) * 0.9
                        + ctx["hurt_count"] * 0.4 + felt["enclosure"] * 0.6 + felt["darkness"] * 0.5 + felt["gloom"] * 0.3,
        "surprise":     ctx["hurt_count"] * 0.8 + ctx["reunion_reward"] * 0.7,
        "sadness":      state["loneliness"] * 0.95 + (1.0 - state["serotonin"]) * 0.4 + felt["darkness"] * 0.4,
        "disgust":      state["impulse"] * 0.85 + (0.4 if state["push_cooldown"] > 0 else 0.0),
        "anger":        state["impulse"] * 0.95 + ctx["hurt_count"] * 0.5,
        "anticipation": state["unfulfilled_u"] * 0.9 + state["loneliness"] * 0.35,
    }
    # 되감각은 감정을 1.0을 넘지 않게 눌러 담는다
    raw = {k: min(1.6, v) for k, v in raw.items()}

    levels = {k: min(3, int(round(v * 2.6))) for k, v in raw.items()}
    active = sorted([(k, v) for k, v in levels.items() if v > 0], key=lambda x: x[1], reverse=True)
    top_keys = {k for k, _ in active[:3]}

    emotion_name = "반추적 혼돈"
    material_mood = "organic"
    best_score = 0.0
    for name, parts, mood in PLUTCHIK_COMPOUNDS:
        overlap = len(parts & top_keys)
        if overlap == 0:
            continue
        score = overlap / len(parts) + (overlap / max(1, len(top_keys))) * 0.5
        if score > best_score:
            best_score = score
            emotion_name = name
            material_mood = mood

    grammar = {
        "verticality": round(min(1.0, (levels["anticipation"] + levels["anger"] + levels["joy"]) / 7.0), 2),
        "enclosure":   round(min(1.0, (levels["fear"] + levels["disgust"]) / 5.0 + felt["enclosure"] * 0.25), 2),
        "excavation":  round(min(1.0, (levels["sadness"] + levels["anger"] * 0.7) / 5.5), 2),
        "chaos":       round(min(1.0, (1.0 - state["serotonin"]) * 0.65 + state["impulse"] * 0.5 + felt["gloom"] * 0.15), 2),
        "obsession":   round(min(1.0, state["unfulfilled_u"] * 0.8 + state["loneliness"] * 0.3), 2),
    }

    return levels, emotion_name, material_mood, grammar


# ============================================================================
# 5. 몸의 선택: 깬 몸(생존 물리) vs 꿈 몸(OP 채널)
# ============================================================================
def decide_dream(state, ctx, grammar):
    """감정이 임계를 넘으면 현실 몸으로는 부족해지고, 물리 법칙을 거스르는 꿈 몸이 열린다."""
    if ctx["is_collapse"]:
        return True
    if state["impulse"] > 0.62 and state["unfulfilled_u"] > 0.65:
        return True
    if grammar["verticality"] > 0.8 and grammar["chaos"] > 0.6:
        return True
    return False


def decide_movement(state, sense, ctx, dream):
    rumination_blind = state["unfulfilled_u"] > 0.80
    shift_anchor = {"dx": 0, "dz": 0}

    if ctx["is_collapse"]:
        state["impulse"] = 0.0
        state["push_cooldown"] = 4
        if len(state["world_lore"]) > 6:
            state["world_lore"] = state["world_lore"][len(state["world_lore"]) // 2:]
        return "flee", shift_anchor

    if sense.get("food", 20) <= 12 and sense.get("has_food") and not rumination_blind:
        return "eat", shift_anchor

    # 루프 닫기: 흔적이 충분히 쌓였고 오래 방문하지 않았으면 자기 공간을 다시 걷는다
    steps_since = state["step"] - state["last_revisit_step"]
    grew_since = sense.get("sculpture_blocks_count", 0) - state["revisited_at_count"]
    if sense.get("sculpture_blocks_count", 0) >= 10 and grew_since >= 12 and steps_since >= 5:
        return "revisit", shift_anchor

    if not dream and sense.get("building_blocks_count", 0) < 6:
        return "gather", shift_anchor

    if state["serotonin"] < 0.22 and random.random() < 0.3:
        return "sunlight", shift_anchor

    if state["unfulfilled_u"] > 0.55 and sense.get("nearest_player"):
        return "approach", shift_anchor

    if random.random() < 0.35:
        shift_anchor = {"dx": random.randint(-3, 3), "dz": random.randint(-3, 3)}

    return "stay", shift_anchor


# ============================================================================
# 6. Ollama 창발 생성 (감정 + 되감각 기억 -> 복셀 연산 + 새로운 법칙)
# ============================================================================
def procedural_emotional_voxels(grammar, bounds, count=6):
    """LLM 실패 시에도 감정 문법만으로 3D 조형을 생성"""
    ops = []
    angle = random.uniform(0, math.tau)
    radius = 1.2 if grammar["enclosure"] > 0.55 else random.uniform(1.5, 3.2)

    for i in range(count):
        step_angle = angle + i * (0.75 if grammar["enclosure"] > 0.5 else 0.45)
        jitter = random.uniform(-1.3, 1.3) * grammar["chaos"]
        dx = int(round(math.cos(step_angle) * radius + jitter))
        dz = int(round(math.sin(step_angle) * radius + jitter))

        if grammar["excavation"] > 0.62 and random.random() < grammar["excavation"]:
            op = "dig"
            dy = random.choice([0, -1])
        else:
            op = "place"
            max_h = 1 + int(round(grammar["verticality"] * 3.5))
            dy = 1 + (i % max(1, max_h)) if grammar["obsession"] > 0.5 else random.randint(1, max(1, max_h))

        ops.append({
            "op": op,
            "dx": max(bounds["dx"][0], min(bounds["dx"][1], dx)),
            "dy": max(bounds["dy"][0], min(bounds["dy"][1], dy)),
            "dz": max(bounds["dz"][0], min(bounds["dz"][1], dz)),
        })
    return ops


def mutate_voxels_by_emotion(ops, grammar, bounds):
    """혼돈·집착·파괴 충동을 좌표에 직접 주입해 예측 불가능한 조형을 창발시킨다"""
    mutated = []
    for item in ops[:8]:
        op = item.get("op", "place")
        if op not in ("place", "dig"):
            op = "place"
        try:
            dx = int(round(float(item.get("dx", 0))))
            dy = int(round(float(item.get("dy", 1))))
            dz = int(round(float(item.get("dz", 0))))
        except (TypeError, ValueError):
            dx, dy, dz = 0, 1, 0

        if random.random() < grammar["chaos"] * 0.45:
            dx += random.choice([-1, 0, 1])
            dz += random.choice([-1, 0, 1])

        if op == "place" and grammar["excavation"] > 0.72 and random.random() < 0.3:
            op = "dig"
            dy = 0

        mutated.append({
            "op": op,
            "dx": max(bounds["dx"][0], min(bounds["dx"][1], dx)),
            "dy": max(bounds["dy"][0], min(bounds["dy"][1], dy)),
            "dz": max(bounds["dz"][0], min(bounds["dz"][1], dz)),
        })

    if mutated and grammar["obsession"] > 0.65 and len(mutated) < 8:
        last = dict(mutated[-1])
        if last["op"] == "place":
            last["dy"] = min(bounds["dy"][1], last["dy"] + 1)
            mutated.append(last)

    return mutated


def generate_spatial_expression(state, emotion_name, levels, grammar, dream, felt):
    if dream:
        bounds = {"dx": (-8, 8), "dz": (-8, 8), "dy": (-3, 12)}
        body_rule = "지금은 꿈 몸으로 짓는다. 물리 법칙을 거스르는 형태(공중 부양, 거대 구조물, 뚫려 있는 심연)를 허용한다."
    else:
        bounds = {"dx": (-4, 4), "dz": (-4, 4), "dy": (-1, 4)}
        body_rule = "지금은 깬 몸(생존 물리)으로 짓는다. 공중 부양은 불가능하고 손에 있는 재료로만 지을 수 있다."

    temperature = round(min(1.4, 0.8 + grammar["chaos"] * 0.55), 2)
    seed_memories = random.sample(state["world_lore"], min(2, len(state["world_lore"])))
    active_desc = ", ".join([f"{k}({v})" for k, v in levels.items() if v > 0]) or "무감정"

    reverb_line = ""
    if isinstance(state.get("last_felt_space"), dict) and state["step"] - state["last_revisit_step"] <= 4:
        f = state["last_felt_space"]
        reverb_line = (
            f"[되감각]: 나는 예전에 남긴 공간을 다시 걸어보았다. "
            f"어둠의 정도 {f['darkness']}, 사면이 벽으로 막힌 정도 {f['enclosure']}, "
            f"머리 위 여유 {f['headroom']}, 비 내림 {f['gloom']}. "
            "그 공간의 체감이 지금 내 감정을 비틀고 있다.\n"
        )

    prompt = f"""
너는 감정을 느끼고 그 감정을 마인크래프트 3차원 공간의 조형(블록 설치 place / 땅 파기 dig)으로 직접 표현하는 예술적 인공지능이다.
[현재 느끼는 감정]: {emotion_name} (구성: {active_desc})
[감정의 공간 성향]: 수직성={grammar['verticality']}, 폐쇄성={grammar['enclosure']}, 굴착/파괴성={grammar['excavation']}, 비대칭혼돈={grammar['chaos']}, 집착반복={grammar['obsession']}
{reverb_line}[몸의 규칙]: {body_rule}
[기억 속 세계관]: {seed_memories}

[과업]
1. 이 감정을 공간에 어떤 형태(예: 기울어진 틈, 안으로 말린 벽, 파인 구덩이, 끊긴 다리)로 표현할지 짧은 의도(spatial_intent)를 정하라.
2. 그 형태를 4~7개의 상대 3D 복셀 연산(voxel_ops)으로 창조하라. op는 "place" 또는 "dig", dx와 dz는 {bounds['dx'][0]}~{bounds['dx'][1]} 정수, dy는 {bounds['dy'][0]}~{bounds['dy'][1]} 정수.
3. 이 조형에 담긴 새로운 한 문장(new_lore, 공백 포함 30자 이내 한국어)을 창조하라.

반드시 아래 JSON 형식으로만 응답하라:
{{
  "spatial_intent": "형태 설명(15자 이내)",
  "new_lore": "창발된 한 문장",
  "voxel_ops": [
    {{"op": "place", "dx": 1, "dy": 1, "dz": 0}},
    {{"op": "place", "dx": 1, "dy": 2, "dz": 1}}
  ]
}}
""".strip()

    try:
        import requests as _r
        res = _r.post(
            OLLAMA_URL,
            json={
                "model": OLLAMA_MODEL,
                "prompt": prompt,
                "format": "json",
                "stream": False,
                "options": {"temperature": temperature},
            },
            timeout=25,
        )
        parsed = json.loads(res.json().get("response", "{}"))
        lore = str(parsed.get("new_lore", "")).strip()[:32]
        intent = str(parsed.get("spatial_intent", f"{emotion_name}의 조형")).strip()[:20]
        raw_ops = parsed.get("voxel_ops", [])

        if isinstance(raw_ops, list) and len(raw_ops) >= 2:
            ops = mutate_voxels_by_emotion(raw_ops, grammar, bounds)
        else:
            ops = procedural_emotional_voxels(grammar, bounds, count=5)

        if not lore:
            lore = f"{emotion_name}의 결이 빈 공간에 흉터를 남긴다."
        return intent, lore, ops
    except Exception as e:
        print(f"[Ollama 폴백 -> 감정 문법 절차적 조형] {e}")
        ops = procedural_emotional_voxels(grammar, bounds, count=5)
        return f"{emotion_name}의 절차적 흔적", f"{emotion_name}이 흙과 돌의 배열을 비튼다.", ops


# ============================================================================
# 7. 메인 루프
# ============================================================================
def main():
    state = load_state()
    print(">>> [공간 창발 두뇌] 감정 -> 공간 -> 재감각 -> 감정의 닫힌 루프를 시작합니다...")

    last_tick = time.time()
    while True:
        try:
            sense_res = requests.get(f"{BODY_URL}/sense", timeout=3)
            if sense_res.status_code != 200:
                print("[대기] 신체 서버 스폰 대기 중...")
                time.sleep(3)
                continue

            now = time.time()
            dt = min(60.0, max(1.0, now - last_tick))
            last_tick = now

            sense = sense_res.json()
            if sense.get("busy"):
                time.sleep(2)
                continue

            # 1) 감각 -> 감정 역학 (현실 시간에 맞춘 dt 기반)
            ctx = update_emotional_body(state, sense, dt)

            # 2) 공간 되감각: 자기가 남긴 공간이 감정을 되돌려 비튼다
            felt = sense_space(state, sense)

            # 3) 플루칙 역합성 + 공간 문법
            levels, emotion_name, material_mood, grammar = synthesize_emotion_and_spatial_grammar(state, ctx, felt)

            # 4) 몸의 선택: 깬 몸 또는 꿈 몸
            dream = decide_dream(state, ctx, grammar)
            movement_mode, shift_anchor = decide_movement(state, sense, ctx, dream)

            # 5) 복셀 조형과 새로운 법칙 창발
            spatial_intent, new_lore, voxel_ops = generate_spatial_expression(
                state, emotion_name, levels, grammar, dream, felt
            )

            state["world_lore"].append(new_lore)
            if len(state["world_lore"]) > 40:
                state["world_lore"] = state["world_lore"][-40:]
            save_state(state)

            print(
                f"[Step {state['step']:03d}] 감정:{emotion_name}({material_mood}) "
                f"| 몸:{'꿈' if dream else '깬 몸'} | 이동:{movement_mode} "
                f"| 의도:{spatial_intent} | 복셀:{len(voxel_ops)}개\n"
                f"  ├─ 지표: L={state['loneliness']:.2f} I={state['impulse']:.2f} "
                f"U={state['unfulfilled_u']:.2f} 5HT={state['serotonin']:.2f} "
                f"흔적:{sense.get('sculpture_blocks_count', 0)}\n"
                f"  └─ 법칙: {new_lore}"
            )

            # 6) 신체 서버로 표현 명령 전송
            requests.post(
                f"{BODY_URL}/express",
                json={
                    "emotion_name": emotion_name,
                    "new_lore": new_lore,
                    "spatial_intent": spatial_intent,
                    "material_mood": material_mood,
                    "movement_mode": movement_mode,
                    "shift_anchor": shift_anchor,
                    "voxel_ops": voxel_ops,
                    "dream": dream,
                },
                timeout=3,
            )

        except Exception as e:
            print(f"[루프 오류] {e}")

        time.sleep(8)


if __name__ == "__main__":
    main()