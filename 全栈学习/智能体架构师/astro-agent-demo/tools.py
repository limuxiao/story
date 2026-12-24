"""Agent 可调用的工具集：检索知识库 + 天体物理计算。"""

import math

G = 6.674e-11
C = 3.0e8
M_SUN = 1.989e30


def schwarzschild_radius(mass_sun=1.0):
    """史瓦西半径，返回千米。R_s = 2GM / c^2"""
    r = 2 * G * (mass_sun * M_SUN) / (C * C)
    return {"tool": "schwarzschild_radius", "mass_sun": mass_sun, "radius_km": round(r / 1000, 3)}


def main_sequence_lifetime(mass_sun=1.0):
    """主序寿命估算，返回亿年。t ≈ 100亿年 * M^-2.5"""
    years = 1.0e10 * (mass_sun ** -2.5)
    return {
        "tool": "main_sequence_lifetime",
        "mass_sun": mass_sun,
        "lifetime_years": round(years),
        "lifetime_billion_years": round(years / 1e9, 2),
    }


def habitable_zone(star_luminosity=1.0):
    """宜居带粗估（AU），基于太阳宜居带 0.95~1.67 AU 按光度平方根缩放。"""
    scale = math.sqrt(star_luminosity)
    return {
        "tool": "habitable_zone",
        "luminosity_sun": star_luminosity,
        "inner_au": round(0.95 * scale, 3),
        "outer_au": round(1.67 * scale, 3),
    }


def knowledge_search(index, query, top_k=3):
    """检索知识库，返回结构化结果。"""
    hits = index.search(query, top_k=top_k)
    return {
        "tool": "knowledge_search",
        "query": query,
        "results": [
            {"source": c["source"], "title": c["title"], "text": c["text"], "score": s}
            for c, s in hits
        ],
    }


TOOL_REGISTRY = {
    "schwarzschild_radius": schwarzschild_radius,
    "main_sequence_lifetime": main_sequence_lifetime,
    "habitable_zone": habitable_zone,
}


def dispatch(name, arguments):
    """按工具名分发计算类工具。"""
    if name not in TOOL_REGISTRY:
        return {"ok": False, "error": f"未知工具: {name}"}
    try:
        return TOOL_REGISTRY[name](**arguments)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
