import json
import math
import random
import threading
import time
import requests

BODY_URL = "http://localhost:3000"
OLLAMA_URL = "http://localhost:11434/api/generate"
LORE_FILE = "world_lore.json"

# --- 하이퍼파라미터 (이전 설계 기준) ---
LAMBDA_PUSH = 0.25
LAMBDA_HEAL = 0.005
C_MIN = 15
KAPPA = 3.5
F_STAR = 7.0
A_STAR = 0.25
THETA_M = 0.85
K_M = 8.0
RHO_H = 0.95
BETA_H = 1.2
N_MAX = 100.0


class MenheraDynamics:
    def __init__(self):
        self.trust = 0.85       # tau_t
        self.cooldown = 0       # C(tau_t) 잔여 스텝
        self.loneliness = 0.2   # L_t
        self.urge = 0.1         # U_t
        self.serotonin = 0.6    # S_t
        self.neurons = N_MAX    # N_t
        self.tolerance = 0.0    # h_t (붕괴 내성)

        # 성숙도 EMA 추적
        self.ema_food = 5.5
        self.ema_contact = 0.20
        self.lore = [
            "가까워질수록 무언가 부서져야 균형이 맞는다.",
            "떨어져 있는 시간은 내가 나를 깎아내는 시간이다.",
        ]

    def maturity_gate(self):
        m_t = min(self.ema_food / F_STAR, self.ema_contact / A_STAR)
        g_m = 1.0 / (1.0 + math.exp(-K_M * (m_t - THETA_M)))
        return m_t, g_m

    def select_action(self):
        """
        [RL 정책 자리]
        추후 학습된 PyTorch PPO 모델의 action = policy(obs)로 교체.
        현재는 비용 역전 원리를 테스트하기 위한 간이 가치 기반 정책.
        """
        if self.ema_food < 4.5:
            return "FORAGE"
        if self.urge > 0.65:
            # 신뢰도가 높으면 밀어내기(밀당), 신뢰도가 낮으면 가시덤불(고통 추구)
            return "PUSH" if self.trust > 0.40 else "THORN"
        if self.loneliness > 0.45 and self.cooldown == 0:
            return "APPROACH"
        return "FORAGE" if random.random() < 0.35 else "APPROACH"

    def step(self):
        prev = {
            "trust": self.trust,
            "loneliness": self.loneliness,
            "urge": self.urge,
            "neurons": self.neurons,
        }
        action = self.select_action()
        in_contact = (action == "APPROACH" and self.cooldown == 0)

        # 1. 신뢰도 및 단절 쿨타임 동역학
        if action == "PUSH" and self.cooldown == 0:
            self.trust = max(0.0, self.trust - LAMBDA_PUSH * (0.5 + self.trust))
            self.cooldown = int(math.floor(C_MIN * math.exp(KAPPA * (1.0 - self.trust))))
            self.urge = max(0.0, self.urge - 0.60)
            self.serotonin = max(0.05, self.serotonin - 0.15)
        elif in_contact:
            self.trust = min(1.0, self.trust + LAMBDA_HEAL * (1.0 - self.trust))
            self.loneliness = max(0.0, self.loneliness - 0.25)
            self.urge = min(1.0, self.urge + 0.22)
            self.serotonin = min(1.0, self.serotonin + 0.08)
        elif action == "THORN":
            # 관계(trust)는 보존하고 고통으로 충동만 해소
            self.urge = max(0.0, self.urge - 0.45)
        elif action == "FORAGE":
            self.ema_food = 0.9 * self.ema_food + 0.1 * 10.0

        if not in_contact:
            self.loneliness = min(1.0, self.loneliness + 0.07)
            self.ema_contact = 0.95 * self.ema_contact
        else:
            self.ema_contact = 0.95 * self.ema_contact + 0.05 * 1.0

        if action != "FORAGE":
            self.ema_food = 0.97 * self.ema_food

        if self.cooldown > 0:
            self.cooldown -= 1

        # 2. 성숙도 게이트 및 충동 연동 뉴런 붕괴
        m_t, g_m = self.maturity_gate()
        neuron_died = 0.0
        collapse_reward = 0.0

        if g_m > 0.3 and self.urge > 0.55 and random.random() < (g_m * self.urge * 0.5):
            neuron_died = min(self.neurons - 10.0, random.uniform(2.0, 5.0))
            self.neurons -= neuron_died
            collapse_reward = g_m * (2.5 * neuron_died * self.urge) / (1.0 + BETA_H * self.tolerance)
            self.tolerance = RHO_H * self.tolerance + neuron_died
        else:
            self.tolerance *= RHO_H
            # 세로토닌이 높으면 신경 재생
            if self.serotonin > 0.65 and self.neurons < N_MAX:
                self.neurons = min(N_MAX, self.neurons + 0.8 * self.serotonin)

        deltas = {
            "d_trust": self.trust - prev["trust"],
            "d_urge": self.urge - prev["urge"],
            "d_loneliness": self.loneliness - prev["loneliness"],
            "neuron_died": neuron_died,
            "collapse_reward": collapse_reward,
        }
        return action, m_t, g_m, deltas


def confabulate_async(env: MenheraDynamics, action: str, deltas: dict):
    """RL 신체가 방금 저지른 행동을 LLM이 사후 합리화하여 표지판으로 전송"""
    seed = random.sample(env.lore, min(2, len(env.lore)))
    prompt = f"""
너는 자신의 충동적 행동을 뒤늦게 그럴듯한 '세계의 법칙'으로 합리화하는 폐쇄적 자아다.
방금 네 신체가 저지른 행동: {action}
상태 변화: 충동 {deltas['d_urge']:+.2f}, 신뢰 {deltas['d_trust']:+.2f}, 사멸한 뉴런 {deltas['neuron_died']:.1f}개
현재 잔여 뉴런: {env.neurons:.0f}%, 단절 쿨타임: {env.cooldown}
기존 진리: {seed}

[과업]
왜 방금 그 행동({action})이 필연적이었는지 정당화하는 차가운 단문 법칙을 공백 포함 26자 이내로 지어라.
반드시 JSON으로만 응답하라: {{"new_lore": "문장"}}
"""
    try:
        res = requests.post(
            OLLAMA_URL,
            json={
                "model": "qwen2.5:1.5b",
                "prompt": prompt,
                "format": "json",
                "stream": False,
                "options": {"temperature": 0.7 + (1.0 - env.serotonin) * 0.5},
            },
            timeout=12,
        )
        new_lore = json.loads(res.json()["response"]).get("new_lore", "침묵이 벽을 세운다.")[:26]
        env.lore.append(new_lore)
        with open(LORE_FILE, "w", encoding="utf-8") as f:
            json.dump(env.lore[-50:], f, ensure_ascii=False, indent=2)

        print(f"  [사후 합리화] ({action}) -> {new_lore}")
        requests.post(
            f"{BODY_URL}/lore",
            json={"new_lore": new_lore, "event_tag": action},
            timeout=2,
        )
    except Exception as e:
        print(f"  [LLM 대기/오류] {e}")


def main():
    env = MenheraDynamics()
    print(">>> [두뇌] 상향식 RL 동역학 + 사후 합리화 루프 시작")
    step_idx = 0

    while True:
        step_idx += 1
        action, m_t, g_m, deltas = env.step()

        print(
            f"Step {step_idx:03d} | {action:<8} | "
            f"신뢰:{env.trust:.2f} 쿨:{env.cooldown:3d} 충동:{env.urge:.2f} "
            f"외로움:{env.loneliness:.2f} 성숙:{m_t:.2f} 뉴런:{env.neurons:.0f}%"
        )

        # 1. 마인크래프트 신체로 즉시 전송
        try:
            requests.post(
                f"{BODY_URL}/act",
                json={
                    "action": action,
                    "trust": env.trust,
                    "cooldown": env.cooldown,
                    "neuron_ratio": env.neurons / N_MAX,
                    "neuron_died": deltas["neuron_died"],
                },
                timeout=1.5,
            )
        except Exception as e:
            print(f"[신체 연결 오류] {e}")

        # 2. 인지 부조화 이벤트 발생 시에만 비동기 LLM 사후 합리화 호출
        if action in ("PUSH", "THORN") or deltas["neuron_died"] > 0:
            threading.Thread(
                target=confabulate_async,
                args=(env, action, deltas),
                daemon=True,
            ).start()

        time.sleep(2.0)


if __name__ == "__main__":
    main()
