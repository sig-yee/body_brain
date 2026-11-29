import json
import os
import random
import time
import requests

LORE_FILE = "world_lore.json"

# 기존에 쌓인 세계관이 있으면 불러오고, 없으면 초기 시드 생성
if os.path.exists(LORE_FILE):
    with open(LORE_FILE, "r", encoding="utf-8") as f:
        state = json.load(f)
else:
    state = {
        "anxiety": 0.7,
        "obsession": 0.8,
        "world_lore": [
            "모든 빛은 누군가 나를 버릴 때 생기는 균열이다.",
            "숫자 4는 영원히 닫히지 않는 문이다.",
        ],
    }


def save_state(state):
    with open(LORE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)


def update_emotion(state):
    state["anxiety"] = min(
        1.0, max(0.1, state["anxiety"] + random.uniform(-0.15, 0.25))
    )
    state["obsession"] = min(
        1.0, max(0.1, state["obsession"] + random.uniform(-0.1, 0.25))
    )

    # 감정 임계점 돌파 (붕괴 이벤트)
    is_collapse = (state["anxiety"] > 0.90) and (state["obsession"] > 0.90)
    if is_collapse and len(state["world_lore"]) > 4:
        half = len(state["world_lore"]) // 2
        state["world_lore"] = state["world_lore"][half:]
        state["anxiety"] = 0.35
        print(
            "\n>>> [경고: 감정 임계점 돌파! 기존 세계관의 절반이 붕괴합니다.]\n"
        )

    return state, is_collapse


def generate_and_manifest(state, is_collapse):
    temperature = 0.7 + (state["anxiety"] * 0.6)
    seed_memories = random.sample(
        state["world_lore"], min(2, len(state["world_lore"]))
    )

    action_type = (
        "COLLAPSE_TNT"
        if is_collapse
        else (
            "BUILD_MONOLITH" if state["obsession"] > 0.72 else "SCATTER_WEB"
        )
    )
    block_type = (
        "tnt"
        if is_collapse
        else (
            "crying_obsidian"
            if state["anxiety"] > 0.72
            else "amethyst_block"
        )
    )
    intensity = int(state["obsession"] * 15)

    system_prompt = f"""
    너는 오직 너만의 폐쇄된 정신 세계를 창조하는 존재다. 세상의 보편적 상식은 모두 거짓이다.
    현재 불안도: {state['anxiety']:.2f}, 집착도: {state['obsession']:.2f}
    너의 세계에서 이미 증명된 진리들: {seed_memories}
    
    [과업]
    위 진리들과 너의 극단적인 감정 상태를 결합하여, 이 세계를 설명하는 '새로운 법칙'을 공백 포함 28자 이내의 한 문장으로 창조하라.
    반드시 아래 JSON 형식으로만 응답하라.
    {{
        "new_lore": "창조한 한 문장"
    }}
    """

    try:
        response = requests.post(
            "http://localhost:11434/api/generate",
            json={
                "model": "qwen2.5:3b",
                "prompt": system_prompt,
                "format": "json",
                "stream": False,
                "options": {"temperature": temperature},
            },
            timeout=15,
        )

        result_json = json.loads(response.json()["response"])
        new_truth = result_json.get("new_lore", "침묵이 벽을 세운다.")[:28]

        # 새로운 진리를 DB에 영구 저장
        state["world_lore"].append(new_truth)
        save_state(state)

        print(
            f"[불안:{state['anxiety']:.2f} | 집착:{state['obsession']:.2f}]"
            f" 새로운 법칙: {new_truth}"
        )

        # 신체 서버(Node.js)로 전송할 페이로드 구성
        payload = {
            "new_lore": new_truth,
            "action_type": action_type,
            "block_type": block_type,
            "intensity": intensity,
        }
        requests.post("http://localhost:3000/act", json=payload, timeout=2)

    except Exception as e:
        print(f"루프 처리 중 대기/오류: {e}")


print(">>> [두뇌] 닫힌 세계(Closed Loop) 자율 사고를 시작합니다...")
while True:
    state, is_collapse = update_emotion(state)
    generate_and_manifest(state, is_collapse)
    time.sleep(8)
