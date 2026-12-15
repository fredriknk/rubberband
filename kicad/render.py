"""Draw a routed board as SVG with the pours faint and underneath, so the routing stays visible.

usage: python render.py OUT.svg TITLE=BOARD.kicad_pcb [TITLE=BOARD.kicad_pcb ...]   (boards side by side)
"""
import sys
from html import escape
import pcbnew

BACK, FRONT, PAD, VIA = "#3b82f6", "#e5484d", "#d9a441", "#f5f5f5"
mm = lambda v: round(v / 1e6, 3)


def path(poly):
    out = []
    for i in range(poly.OutlineCount()):
        rings = [poly.Outline(i)] + [poly.Hole(i, k) for k in range(poly.HoleCount(i))]
        for r in rings:
            out.append("M" + "L".join(f"{mm(r.CPoint(j).x)} {mm(r.CPoint(j).y)}" for j in range(r.PointCount())) + "Z")
    return "".join(out)


def board(file, title, dx):
    b = pcbnew.LoadBoard(file)
    edge = pcbnew.SHAPE_POLY_SET()
    if not b.GetBoardPolygonOutlines(edge, True) or not edge.OutlineCount():
        raise ValueError(f"{file} has no closed Edge.Cuts outline")
    box = edge.BBox()
    x, y, w, h = mm(box.GetLeft()), mm(box.GetTop()), mm(box.GetWidth()), mm(box.GetHeight())
    s = [f'<g transform="translate({dx - x} {3 - y})">', f'<text x="{x}" y="{y - 1}" font-size="1.7" fill="#d4d4d8">{escape(title)}</text>',
         f'<path d="{path(edge)}" fill="#10261f" stroke="#5b8f7b" stroke-width=".2" fill-rule="evenodd"/>']
    for layer, color in ((pcbnew.B_Cu, BACK), (pcbnew.F_Cu, FRONT)):
        for z in b.Zones():
            if z.IsOnLayer(layer) and not z.GetIsRuleArea():
                copper = z.GetFilledPolysList(layer)
                if copper.OutlineCount():
                    s.append(f'<path d="{path(copper)}" fill="{color}" fill-opacity=".13" fill-rule="evenodd"/>')
    for f in b.GetFootprints():
        for p in f.Pads():
            q = pcbnew.SHAPE_POLY_SET()
            p.TransformShapeToPolygon(q, pcbnew.B_Cu if f.IsFlipped() else pcbnew.F_Cu, 0, 5000, pcbnew.ERROR_INSIDE)
            if q.OutlineCount():
                s.append(f'<path d="{path(q)}" fill="{PAD}" fill-opacity="{.45 if f.IsFlipped() else .8}" fill-rule="evenodd"/>')
    tracks = list(b.GetTracks())
    for layer, color in ((pcbnew.B_Cu, BACK), (pcbnew.F_Cu, FRONT)):
        for t in tracks:
            if t.GetClass() != "PCB_VIA" and t.GetLayer() == layer:
                a, e = t.GetStart(), t.GetEnd()
                style = f'stroke="{color}" stroke-width="{mm(t.GetWidth())}" stroke-linecap="round"'
                if isinstance(t, pcbnew.PCB_ARC):
                    mid = t.GetMid()
                    radius = mm(t.GetRadius())
                    large = int(abs(t.GetAngle().AsDegrees()) > 180)
                    sweep = int((mid.x - a.x) * (e.y - a.y) > (mid.y - a.y) * (e.x - a.x))
                    s.append(f'<path d="M{mm(a.x)} {mm(a.y)} A{radius} {radius} 0 {large} {sweep} {mm(e.x)} {mm(e.y)}" fill="none" {style}/>')
                else:
                    s.append(f'<line x1="{mm(a.x)}" y1="{mm(a.y)}" x2="{mm(e.x)}" y2="{mm(e.y)}" {style}/>')
    for t in tracks:
        if t.GetClass() == "PCB_VIA":
            c = t.GetPosition()
            s.append(f'<circle cx="{mm(c.x)}" cy="{mm(c.y)}" r="{mm(t.GetWidth(pcbnew.F_Cu) / 2)}" fill="{VIA}"/><circle cx="{mm(c.x)}" cy="{mm(c.y)}" r="{mm(t.GetDrillValue() / 2)}" fill="#111"/>')
    for f in b.GetFootprints():
        ps = [p.GetBoundingBox() for p in f.Pads()]
        if not ps:
            continue
        x0, x1 = min(p.GetLeft() for p in ps), max(p.GetRight() for p in ps)
        y0, y1 = min(p.GetTop() for p in ps), max(p.GetBottom() for p in ps)
        size = max(.55, min(1.6, mm(min(x1 - x0, y1 - y0)) * .5))
        s.append(f'<text x="{mm((x0 + x1) / 2)}" y="{mm((y0 + y1) / 2) + size * .35}" font-size="{size}" text-anchor="middle" fill="#fff" stroke="#111" stroke-width=".15" paint-order="stroke">{escape(f.GetReference())}</text>')
    s.append("</g>")
    return "\n".join(s), w, h


def main(out, *items):
    parts, dx, tall = [], 1, 0
    for item in items:
        title, file = item.split("=", 1)
        g, w, h = board(file, title, dx)
        parts.append(g)
        dx, tall = dx + w + 2, max(tall, h)
    W, H = dx - 1, tall + 4
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:.2f} {H:.2f}" font-family="system-ui,sans-serif"><rect width="100%" height="100%" fill="#18181b"/>' + "\n".join(parts) + "</svg>")


if __name__ == "__main__":
    main(*sys.argv[1:])
