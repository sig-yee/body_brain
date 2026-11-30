"""
brain.py — 플루칙 감정 역합성 + 1~5단계(외로움·충동·미완의 욕구·반추) 서바이벌 두뇌

역할:
1. body.js의 GET /sense에서 실제 서바이벌 감각(체력, 배고픔, 햇빛, 플레이어 거리, 고통, 인벤토리)을 수집
2. 실험 보고서 1~5단계 역학(세로토닌, 외로움 L, 충동 I, 미완의 욕구 U, 망각 공포 κ=1.5, 반추) 업데이트
3. 내부 상태를 고정된 플루칙의 8대 1차 감정 벡터로 매핑하고 복합 감정(질투, 고독감, 굴욕감, 공격성, 고독욕 등) 역합성
4. 로컬 Ollama(qwen2.5:3b)를 통해 기존 세계관과 역합성된 감정을 결합해 '없던 새로운 법칙(new_lore)' 창발
5. 창발된 감정과 생존 조건에 따라 서바이벌 3D 건축/행동을 선택해 body.js(POST /act)로 전달
"""

import json
import os
import random
import time
import requests

BODY_URL = "http://localhost:3000"
OLLAMA_URL = "http://localhost:11434/api/generate"
OLLAMA_MODEL = "qwen2.5:3b"
STATE_FILE = "world_lore_survival.json"

# ============================================================================
# 1. 상태 초기화 및 영구 저장
# ============================================================================
DEFAULT_STATE = {
    "step": 0,
    "serotonin": 0.35,        # 햇빛 & 접촉으로 상승, 미래 시야/안정도 제어
    "loneliness": 0.45,       # 4단계 L: 단절 시 상승, 접촉 시 급감
    "impulse": 0.15,          # 4단계 I: 접촉 중 축적, 일정 임계치에서 밀어내기 유발
    "unfulfilled_u": 0.25,    # 5단계 U: 접촉하고 싶으나 막혀 있을 때 축적
    "kappa": 1.5,             # 5단계 망각 공포 계수 (>1 이면 막혀 있는 동안 U 증폭)
    "push_cooldown": 0,       # 밀어내기 후 자발적 단절 잔여 스텝
    "world_lore": [
        "모든 빛은 누군가 나를 버릴 때 생기는 균열이다.",
        "높이 쌓인 돌만이 내가 사라지지 않았다는 증거다.",
        "가까워질수록 무너질 것이기에 먼저 벽을 세운다."
    ]
}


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
# 2. 1~5단계 실험 보고서 기반 내부 역학 업데이트
# ============================================================================
def update_neuro_dynamics(state, sense):
    state["step"] += 1

    health = sense.get("health", 20.0)
    food = sense.get("food", 20.0)
    sky_light = sense.get("sky_light", 0.5)
    hurt_count = sense.get("recent_hurt_count", 0)
    player = sense.get("nearest_player")

    in_contact = player is not None and player["distance"] <= 4.5
    player_far = player is None or player["distance"] > 4.5

    # 1단계: 햇빛 기반 세로토닌 조절 (고통/배고픔 시 하락)
    hunger_ratio = max(0.0, (20.0 - food) / 20.0)
    state["serotonin"] += (0.03 * sky_light) - (0.04 * hunger_ratio) - (0.12 * hurt_count)
    if in_contact:
        state["serotonin"] += 0.05  # 4단계 다정함 보상

    # 4단계: 외로움(L)과 충동(I)
    if in_contact:
        state["loneliness"] -= 0.22
        state["impulse"] += 0.14
        # 5단계 재회 보상: 막혀 있던 미완의 욕구 U가 해소됨
        reunion_reward = state["unfulfilled_u"]
        state["unfulfilled_u"] = 0.0
    else:
        reunion_reward = 0.0
        state["loneliness"] += 0.06
        state["impulse"] -= 0.05

        # 5단계: 미완의 욕구(U) 축적 + 휘발 + 망각 공포(κ)
        block_level = 1.0 if state["push_cooldown"] > 0 else 0.5
        u = state["unfulfilled_u"]
        du_gain = 0.09 * state["loneliness"] * block_level
        du_decay = -0.05 * u
        du_fear = state["kappa"] * 0.05 * u
        state["unfulfilled_u"] = u + du_gain + du_decay + du_fear

    if state["push_cooldown"] > 0:
        state["push_cooldown"] -= 1

    # 0.0 ~ 1.0 클램핑
    for key in ("serotonin", "loneliness", "impulse", "unfulfilled_u"):
        state[key] = round(min(1.0, max(0.0, state[key])), 3)

    # 임계점 붕괴 판정 (충동 폭발 또는 반추 포화)
    is_collapse = (state["impulse"] > 0.78) or (state["unfulfilled_u"] > 0.88 and state["loneliness"] > 0.75)

    return {
        "in_contact": in_contact,
        "player_far": player_far,
        "hunger_ratio": hunger_ratio,
        "health_ratio": health / 20.0,
        "hurt_count": hurt_count,
        "reunion_reward": reunion_reward,
        "is_collapse": is_collapse,
    }


# ============================================================================
# 3. 플루칙 감정 바퀴 역합성 (8대 1차 감정 -> 복합 감정 & 행동 전략)
# ============================================================================
PLUTCHIK_COMPOUNDS = [
    ("공격성", {"anger", "anticipation"}, "PUSH_AWAY_COLLAPSE"),
    ("질투", {"fear", "anger"}, "PUSH_AWAY_COLLAPSE"),
    ("굴욕감", {"disgust", "fear", "anger"}, "BUILD_COCOON"),
    ("고독감", {"sadness", "disgust", "fear"}, "BUILD_MONOLITH"),
    ("절망", {"fear", "sadness"}, "SCATTER_TRACE"),
    ("인정 욕구", {"joy", "fear", "anticipation"}, "APPROACH_CLING"),
    ("고독욕", {"joy", "fear", "disgust"}, "BUILD_COCOON"),
    ("우려", {"anticipation", "fear"}, "BUILD_MONOLITH"),
    ("사랑", {"joy", "trust"}, "APPROACH_CLING"),
    ("낙관", {"anticipation", "joy"}, "SEEK_SUNLIGHT"),
]


def synthesize_plutchik_emotion(state, ctx):
    # 내부 역학 변수를 플루칙 8대 1차 감정(0~3 강도)으로 역투영
    raw = {
        "joy":          state["serotonin"] * 0.7 + ctx["reunion_reward"] * 1.2,
        "trust":        (0.8 if ctx["in_contact"] else 0.15) * state["serotonin"],
        "fear":         state["unfulfilled_u"] * 0.8 + (1.0 - ctx["health_ratio"]) * 0.9 + ctx["hurt_count"] * 0.4,
        "surprise":     ctx["hurt_count"] * 0.8 + ctx["reunion_reward"] * 0.7,
        "sadness":      state["loneliness"] * 0.95 + (1.0 - state["serotonin"]) * 0.4,
        "disgust":      state["impulse"] * 0.85 + (0.4 if state["push_cooldown"] > 0 else 0.0),
        "anger":        state["impulse"] * 0.95 + ctx["hurt_count"] * 0.5,
        "anticipation": state["unfulfilled_u"] * 0.9 + state["loneliness"] * 0.35,
    }

    # 0~3 단계 이산화 (약=1, 기본=2, 강=3)
    levels = {k: min(3, int(round(v * 2.6))) for k, v in raw.items()}
    active = sorted([(k, v) for k, v in levels.items() if v > 0], key=lambda x: x[1], reverse=True)
    top_keys = {k for k, _ in active[:3]}

    best_name = "반추적 혼돈"
    best_action = "BUILD_MONOLITH"
    best_score = 0.0

    for name, parts, default_action in PLUTCHIK_COMPOUNDS:
        overlap = len(parts & top_keys)
        if overlap == 0:
            continue
        score = overlap / len(parts) + (overlap / max(1, len(top_keys))) * 0.5
        if score > best_score:
            best_score = score
            best_name = name
            best_action = default_action

    return levels, best_name, best_action


# ============================================================================
# 4. 서바이벌 의사결정 (반추 시야 흐림 효과 포함) & Ollama 창발 문장 생성
# ============================================================================
def decide_survival_action(state, sense, ctx, default_action):
    # 5단계 반추 효과(H2): 미완의 욕구 U가 극단적으로 높으면 배고픔을 무시하고 내면 집착에 매몰됨
    rumination_blindness = state["unfulfilled_u"] > 0.78

    if ctx["is_collapse"]:
        state["impulse"] = 0.0
        state["push_cooldown"] = 4
        if len(state["world_lore"]) > 6:
            # 붕괴 시 세계관의 절반을 버리고 새로운 법칙으로 재편
            state["world_lore"] = state["world_lore"][len(state["world_lore"]) // 2:]
        return "PUSH_AWAY_COLLAPSE", 5

    # 생존 우선 식사 (단, 극심한 반추에 갇히면 먹이를 놓치는 보고서 H2 현상 반영)
    if sense.get("food", 20) <= 13 and sense.get("has_food") and not rumination_blindness:
        return "EAT_FOOD", 2

    # 건축 행동인데 보유 블록이 부족하면 먼저 서바이벌 채굴 수행
    if default_action in ("BUILD_MONOLITH", "BUILD_COCOON", "SCATTER_TRACE"):
        if sense.get("building_blocks_count", 0) < 4:
            return "GATHER_BLOCKS", 5

    # 세로토닌이 너무 낮고 낮 시간이면 햇빛 탐색 확률 부여
    if state["serotonin"] < 0.22 and random.random() < 0.35:
        return "SEEK_SUNLIGHT", 3

    intensity = max(2, min(6, int(round((state["unfulfilled_u"] + state["loneliness"] + state["impulse"]) * 2.5))))
    return default_action, intensity


def generate_emergent_lore(state, emotion_name, action_type, levels):
    # 감정이 불안정할수록 온도 상승 -> 기존에 없던 비선형적 문장 창발
    temperature = round(0.75 + (1.0 - state["serotonin"]) * 0.45 + state["unfulfilled_u"] * 0.3, 2)
    seed_memories = random.sample(state["world_lore"], min(2, len(state["world_lore"])))
    active_desc = ", ".join([f"{k}({v})" for k, v in levels.items() if v > 0]) or "무감정"

    prompt = f"""
너는 3차원 서바이벌 세계 속에서 스스로의 불안정함으로 세계의 법칙을 창조하는 존재다.
[역합성된 현재 감정]: {emotion_name} (구성: {active_desc})
[내부 지표]: 외로움 {state['loneliness']:.2f}, 충동 {state['impulse']:.2f}, 미완의 욕구 {state['unfulfilled_u']:.2f}, 세로토닌 {state['serotonin']:.2f}
[선택한 3D 행동]: {action_type}
[기존 세계관 기억]: {seed_memories}

[과업]
위 기억들과 현재 감정({emotion_name})을 결합하여, 세상의 상식을 비트는 '새로운 법칙' 또는 '독백'을 공백 포함 32자 이내의 한국어 한 문장으로 창조하라.
반드시 아래 JSON 형식으로만 응답하라.
{{"new_lore": "창조한 한 문장"}}
""".strip()

    try:
        res = requests.post(
            OLLAMA_URL,
            json={
                "model": OLLAMA_MODEL,
                "prompt": prompt,
                "format": "json",
                "stream": False,
                "options": {"temperature": min(1.4, temperature)},
            },
            timeout=20,
        )
        raw_text = res.json().get("response", "{}")
        parsed = json.loads(raw_text)
        lore = str(parsed.get("new_lore", "")).strip()[:32]
        if lore:
            return lore
    except Exception as e:
        print(f"[Ollama 대기/폴백] {e}")

    # Ollama 미응답 시 폴백 문장
    fallbacks = [
        f"{emotion_name}이 돌을 쌓아 침묵을 가둔다.",
        "손에 쥔 흙이 식기 전에 벽을 올려야 한다.",
        "가까워질수록 부서지기에 흔적만 남긴다."
    ]
    return random.choice(fallbacks)


# ============================================================================
# 5. 메인 인지-행동 폐루프 (Closed Loop)
# ============================================================================
def main():
    state = load_state()
    print(">>> [서바이벌 두뇌] 플루칙 역합성 & 1~5단계 자율 사고 루프를 시작합니다...")

    while True:
        try:
            sense_res = requests.get(f"{BODY_URL}/sense", timeout=3)
            if sense_res.status_code != 200:
                print("[대기] 신체 서버 스폰 대기 중...")
                time.sleep(3)
                continue

            sense = sense_res.json()
            if sense.get("busy"):
                time.sleep(2)
                continue

            # 1) 감각 기반 내부 역학 갱신
            ctx = update_neuro_dynamics(state, sense)

            # 2) 플루칙 감정 역합성
            levels, emotion_name, default_action = synthesize_plutchik_emotion(state, ctx)

            # 3) 서바이벌 의사결정
            action_type, intensity = decide_survival_action(state, sense, ctx, default_action)

            # 4) 새로운 문장(세계관) 창발
            new_lore = generate_emergent_lore(state, emotion_name, action_type, levels)
            state["world_lore"].append(new_lore)
            if len(state["world_lore"]) > 40:
                state["world_lore"] = state["world_lore"][-40:]
            save_state(state)

            pos = sense.get("position", {}) or {}
            px, py, pz = pos.get("x", "?"), pos.get("y", "?"), pos.get("z", "?")
            
            print(
                f"[Step {state['step']:03d}] 감정:{emotion_name} | 행동:{action_type}(강도 {intensity}) "
                f"| L:{state['loneliness']:.2f} I:{state['impulse']:.2f} U:{state['unfulfilled_u']:.2f} 5HT:{state['serotonin']:.2f}\n"
                f"  └─ 창발 법칙: {new_lore}"
                f"[Step {state['step']:03d}] 좌표:({px}, {py}, {pz}) "
            )

            # 5) 신체 서버로 행동 명령 전송
            requests.post(
                f"{BODY_URL}/act",
                json={
                    "new_lore": new_lore,
                    "action_type": action_type,
                    "emotion_name": emotion_name,
                    "intensity": intensity,
                },
                timeout=3,
            )

        except Exception as e:
            print(f"[루프 오류] {e}")

        time.sleep(8)


if __name__ == "__main__":
    main()
