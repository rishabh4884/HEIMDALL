"""Distances to convex spherical detector footprints with great-circle edges.

The sign is positive inside. Missing, ambiguous or unsupported footprints do
not exclude an observation. No assumption about a continuous RA coordinate.
"""

from __future__ import annotations

import math
from functools import lru_cache


def parse_polygon(text: str | None) -> list[tuple[float, float]]:
    """Small archive polygons, either bare vertices or an explicit ICRS frame."""
    if not isinstance(text, str):
        return []
    parts = text.replace(",", " ").split()
    if parts and parts[0].upper() == "POLYGON":
        parts = parts[1:]
        if parts and parts[0].upper() == "ICRS":
            parts = parts[1:]
    if not 6 <= len(parts) <= 130 or len(parts) % 2:
        return []
    try:
        nums = list(map(float, parts))
    except ValueError:
        return []
    if not all(map(math.isfinite, nums)) or any(abs(x) > 90 for x in nums[1::2]):
        return []
    return list(zip(nums[0::2], nums[1::2]))


def _direction(ra, dec):
    a, d = math.radians(ra), math.radians(dec)
    return (math.cos(d) * math.cos(a), math.cos(d) * math.sin(a), math.sin(d))


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


@lru_cache(maxsize=4096)
def _edges(vertices):
    if not 3 <= len(vertices) <= 65:
        return None
    directions = []
    for ra, dec in vertices:
        if not math.isfinite(ra) or not math.isfinite(dec) or abs(dec) > 90:
            return None
        d = _direction(ra, dec)
        if not directions or math.dist(d, directions[-1]) > 1e-12:
            directions.append(d)
    if math.dist(directions[0], directions[-1]) < 1e-12:
        directions.pop()
    if len(directions) < 3:
        return None
    centre = tuple(sum(u[i] for u in directions) for i in range(3))
    if any(_dot(centre, u) <= 0 for u in directions):
        return None
    edges = []
    winding = 0
    for a, b in zip(directions, directions[1:] + directions[:1]):
        n = _cross(a, b)
        length = math.hypot(*n)
        if length < 1e-12:
            return None
        normal = tuple(x / length for x in n)
        side = _dot(centre, normal)
        if abs(side) < 1e-12:
            return None
        sign = 1 if side > 0 else -1
        if winding and winding != sign:
            return None
        winding = sign
        if any(sign * _dot(v, normal) < -1e-10 for v in directions):
            return None
        edges.append((a, normal, _cross(normal, a), _cross(normal, b), sign))
    return tuple(edges)


def footprint_margin_deg(poly, ra, dec):
    """Signed minimum distance to the finite arcs. None means unknown coverage."""
    if not poly or not math.isfinite(ra) or not math.isfinite(dec) or abs(dec) > 90:
        return None
    edges = _edges(tuple(tuple(p) for p in poly))
    if not edges:
        return None
    q = _direction(ra, dec)
    shortest = math.pi
    inside = True
    for a, normal, at_start, at_end, sign in edges:
        z = _dot(normal, q)
        if sign * z < -1e-13:
            inside = False
        # Each endpoint is considered once. The perpendicular projection may
        # land beyond either end, especially near a detector corner.
        shortest = min(shortest, math.atan2(math.hypot(*_cross(a, q)), _dot(a, q)))
        if _dot(at_start, q) >= 0 and _dot(at_end, q) <= 0:
            shortest = min(shortest, math.asin(min(1.0, abs(z))))
    return math.degrees(shortest) * (1 if inside else -1)


def footprint_intersects_cone(poly, ra, dec, radius):
    margin = footprint_margin_deg(poly, ra, dec)
    return margin is None or margin >= -radius - 1e-10
