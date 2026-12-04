"""扑克牌表示与牌型评估。

牌用两个字符表示，例如 "As"（黑桃A）、"Td"（方块10）、"2h"（红桃2）。
花色: s=黑桃 h=红桃 d=方块 c=梅花
"""
from itertools import combinations

RANK_CHARS = "23456789TJQKA"
RANK_VALUES = {c: i + 2 for i, c in enumerate(RANK_CHARS)}   # 2..14
VALUE_CHARS = {i + 2: c for i, c in enumerate(RANK_CHARS)}
SUITS = "shdc"
SUIT_SYMBOLS = {"s": "♠", "h": "♥", "d": "♦", "c": "♣"}

CATEGORY_NAMES = {
    8: "同花顺",
    7: "四条",
    6: "葫芦",
    5: "同花",
    4: "顺子",
    3: "三条",
    2: "两对",
    1: "一对",
    0: "高牌",
}


def make_deck():
    """返回一副洗乱前的52张牌列表。"""
    return [r + s for r in RANK_CHARS for s in SUITS]


def rank_name(value: int) -> str:
    """牌力点数的展示名: 内部记法用单字符 T 表示 10, 面向玩家写作 10。"""
    if value == 10:
        return "10"
    return VALUE_CHARS.get(value, str(value))


def evaluate_five(cards):
    """评估5张牌，返回可比较的分值元组（越大越好）。"""
    values = sorted((RANK_VALUES[c[0]] for c in cards), reverse=True)
    is_flush = len({c[1] for c in cards}) == 1

    counts = {}
    for v in values:
        counts[v] = counts.get(v, 0) + 1
    # 按数量降序、点数降序排列的分组，例如葫芦 -> [(13,3),(9,2)]
    groups = sorted(counts.items(), key=lambda kv: (-kv[1], -kv[0]))

    uniq = sorted(set(values), reverse=True)
    straight_high = 0
    if len(uniq) == 5:
        if uniq[0] - uniq[4] == 4:
            straight_high = uniq[0]
        elif uniq == [14, 5, 4, 3, 2]:  # A-5 轮子顺
            straight_high = 5

    if is_flush and straight_high:
        return (8, straight_high)
    if groups[0][1] == 4:
        return (7, groups[0][0], groups[1][0])
    if groups[0][1] == 3 and len(groups) > 1 and groups[1][1] == 2:
        return (6, groups[0][0], groups[1][0])
    if is_flush:
        return (5, *values)
    if straight_high:
        return (4, straight_high)
    if groups[0][1] == 3:
        kickers = [v for v in values if v != groups[0][0]]
        return (3, groups[0][0], *kickers)
    if groups[0][1] == 2 and len(groups) > 1 and groups[1][1] == 2:
        kickers = [v for v in values if v != groups[0][0] and v != groups[1][0]]
        return (2, groups[0][0], groups[1][0], *kickers)
    if groups[0][1] == 2:
        kickers = [v for v in values if v != groups[0][0]]
        return (1, groups[0][0], *kickers)
    return (0, *values)


def best_of_seven(cards7):
    """从7张牌中选出最佳5张。返回 (分值元组, 最佳5张列表)。"""
    best_score = None
    best_cards = None
    for combo in combinations(cards7, 5):
        score = evaluate_five(combo)
        if best_score is None or score > best_score:
            best_score = score
            best_cards = list(combo)
    return best_score, best_cards


def describe(score) -> str:
    """把分值元组转成中文描述，例如 “一对 K”。"""
    cat = score[0]
    name = CATEGORY_NAMES[cat]
    if cat in (8, 4):
        return f"{name}（{rank_name(score[1])} 最大）"
    if cat == 7:
        return f"四条 {rank_name(score[1])}"
    if cat == 6:
        return f"葫芦（{rank_name(score[1])} 带 {rank_name(score[2])}）"
    if cat == 5:
        return f"同花（{rank_name(score[1])} 最大）"
    if cat == 3:
        return f"三条 {rank_name(score[1])}"
    if cat == 2:
        return f"两对 {rank_name(score[1])} 和 {rank_name(score[2])}"
    if cat == 1:
        return f"一对 {rank_name(score[1])}"
    if cat == 0:
        return f"高牌 {rank_name(score[1])}"
    return name
