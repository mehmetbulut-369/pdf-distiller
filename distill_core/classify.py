"""Element classification and removal decisions.

Analysis runs once; when sliders/tiers change only this module runs again
(fast, it does not re-read the pages).
"""
from __future__ import annotations

import math
from collections import defaultdict

from .imgfeat import PHOTO_INK, TEXT_IMAGE
from .model import FILL, IMAGE, SHADING, TEXT, Overrides, PageInfo, Settings

WHITE_LUM = 0.95          # fills lighter than this use no ink; never removed (so nothing underneath is uncovered)
REPEAT_MIN_AREA = 0.0005  # tiny repeats like bullet points are not theme elements


def in_region(view, box) -> bool:
    """Is the text box inside the region: vertical centre inside, horizontal overlap."""
    cy = (view[1] + view[3]) / 2
    return box[1] <= cy <= box[3] and view[0] < box[2] and view[2] > box[0]


LINK_IOU = 0.8            # two graphics covering (almost) the same box are one thing: shadow + picture, fill + outline
LINK_MIN_AREA = 0.0005    # glyph-sized fills (formulas drawn as paths) are not linked
BADGE_MAX_AREA = 0.005    # a text inside a graphic this small is its label ("E" on an icon)
BADGE_MIN_LUM = 0.2       # ...and is not a black shape
BADGE_MAX_TEXT = 0.6      # ...if it fills at most this share of its width (a highlight behind a formula is filled)
BADGE_CENTRE = 0.15       # ...and sits in its middle (offset as a share of the graphic's width/height)


def _iou(a, b) -> float:
    ox = min(a[2], b[2]) - max(a[0], b[0])
    oy = min(a[3], b[3]) - max(a[1], b[1])
    if ox <= 0 or oy <= 0:
        return 0.0
    inter = ox * oy
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)


def _inside(t, h) -> bool:
    return t[0] >= h[0] and t[1] >= h[1] and t[2] <= h[2] and t[3] <= h[3]


def companion_links(pages: list[PageInfo]) -> dict[int, list]:
    """Elements the reader sees as one thing, so they are removed and kept together.

    {page: [(graphic ids, label text ids), ...]}. Graphics whose boxes overlap by LINK_IOU form one
    group (PowerPoint draws a picture's shadow as a separate image under it; a circle is a fill plus
    a stroke). A single text centred in a small graphic is that graphic's label (the "E" on an icon).
    """
    out: dict[int, list] = {}
    for p in pages:
        g = sorted((e for e in p.elements if e.kind != TEXT and e.lum <= WHITE_LUM and e.area >= LINK_MIN_AREA),
                   key=lambda e: e.view[0])
        parent = {e.id: e.id for e in g}

        def root(i, parent=parent):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        for a_i, a in enumerate(g):
            w = a.view[2] - a.view[0]
            for b in g[a_i + 1:]:
                if b.view[0] - a.view[0] > (1 - LINK_IOU) * w:  # IoU <= overlap width / a's width; sorted by x0
                    break
                if _iou(a.view, b.view) >= LINK_IOU:
                    parent[root(b.id)] = root(a.id)
        texts = [e for e in p.elements if e.kind == TEXT]
        # black fills of this size are maths (brackets drawn as paths), not icons
        badges = [h for h in g if h.area <= BADGE_MAX_AREA and (h.kind == IMAGE or h.lum >= BADGE_MIN_LUM)]
        pairs, used = [], set()
        for h in badges:
            hv, hw, hh = h.view, h.view[2] - h.view[0], h.view[3] - h.view[1]
            inside = [t for t in texts if _inside(t.view, hv)]
            if len(inside) != 1:  # frames around formulas hold several boxes
                continue
            t = inside[0].view
            if (t[2] - t[0] <= BADGE_MAX_TEXT * hw
                    and abs((t[0] + t[2] - hv[0] - hv[2]) / 2) <= BADGE_CENTRE * hw
                    and abs((t[1] + t[3] - hv[1] - hv[3]) / 2) <= BADGE_CENTRE * hh):
                pairs.append((h.id, inside[0].id))
                used.add(inside[0].id)
        # Labels of badges side by side ("E  E") can be one text box: it cannot be split, so those
        # badges become one group with it rather than leave a letter floating on the paper.
        for t in texts:
            if t.id in used:
                continue
            tv = t.view
            row = [h for h in badges if h.view[1] <= tv[1] and tv[3] <= h.view[3]
                   and h.view[0] < tv[2] and h.view[2] > tv[0]]
            if (len({root(h.id) for h in row}) >= 2
                    and min(h.view[0] for h in row) <= tv[0] and tv[2] <= max(h.view[2] for h in row)):
                for h in row:
                    parent[root(h.id)] = root(row[0].id)
                pairs.append((row[0].id, t.id))
        labels: dict[str, list] = defaultdict(list)
        for h, t in pairs:
            labels[root(h)].append(t)
        groups: dict[str, list] = defaultdict(list)
        for e in g:
            groups[root(e.id)].append(e.id)
        units = [(tuple(m), tuple(dict.fromkeys(labels.get(r, ()))))
                 for r, m in groups.items() if len(m) > 1 or r in labels]
        if units:
            out[p.index] = units
    return out


def _follow(units, d: set, own: dict, labels: dict, forced_keep: set) -> None:
    """Members of a group share one fate.

    A user's choice on any member (element, signature or region) carries to the members without one;
    "keep" wins over "remove". Without a choice, a member removed by a tier takes the other graphics
    with it, except protected ones (text images, cropped images). Label texts follow a user's choice,
    and a tier's removal only once every graphic of the group is gone (the one exception to "tiers
    never remove text": an icon's letter alone means nothing).
    """
    for members, texts in units:
        choices = {own[i] for i in members + texts if i in own}
        if choices:
            remove = "keep" not in choices
            for i in members + texts:
                if i not in own and (not remove or i not in forced_keep):
                    (d.add if remove else d.discard)(i)
        elif any(i in d for i in members):
            d.update(i for i in members if i not in forced_keep and labels.get(i) != "text_image")
            if all(i in d for i in members):  # an icon's letter alone on the paper means nothing
                d.update(texts)


def _look(e) -> str:
    """What an element looks like, wherever it stands: images by content (their signature already is),
    shapes by kind, size (2 pt steps) and colour."""
    if e.kind == IMAGE:
        return e.sig
    parts = e.sig.split(":")
    colour = ":".join(parts[2:]) if e.kind != SHADING else parts[1]
    return "look:%s:%d,%d:%s" % (e.kind, round((e.bbox[2] - e.bbox[0]) / 2), round((e.bbox[3] - e.bbox[1]) / 2),
                                 colour)


def unit_looks(pages: list[PageInfo], links: dict) -> tuple[dict, dict]:
    """({id: look}, {look: pages}) for the graphics of companion groups (icons, pictures with shadows).

    Signatures of shapes contain their position, so a link icon placed differently on every slide never
    counted as repeated. Only grouped graphics are matched by look: a plain rectangle of the same size and
    colour (a formula frame, a table cell) on many pages is not a theme element.
    """
    by_id = {e.id: e for p in pages for e in p.elements}
    look_of: dict[str, str] = {}
    look_pages: dict[str, set] = defaultdict(set)
    for pg, units in links.items():
        for members, _ in units:
            for i in members:
                look_of[i] = lk = _look(by_id[i])
                look_pages[lk].add(pg)
    return look_of, look_pages


def signature_pages(pages: list[PageInfo]) -> dict[str, set]:
    sp: dict[str, set] = defaultdict(set)
    for p in pages:
        for e in p.elements:
            sp[e.sig].add(p.index)
    return sp


def classify(pages: list[PageInfo], s: Settings, ov: Overrides, sig_pages: dict | None = None,
             img_feats: dict | None = None, forced_keep: set | None = None, links: dict | None = None,
             looks: tuple | None = None):
    """Returns (drops: {page: {id,...}}, labels: {id: class}).

    classes:     white | background | repeated | large | other | text | text_repeated | text_image
    img_feats:   image signature -> {"text": score, ...}; images containing text are not removed
                 automatically (setting)
    forced_keep: cropped images – kept unless the user explicitly says "remove"
    links:       companion_links(pages), computed once per analysis; groups share one fate (_follow)
    looks:       unit_looks(pages, links); a grouped graphic also repeats, and is matched by a
                 signature choice, by its look wherever it stands
    """
    img_feats = img_feats or {}
    forced_keep = forced_keep or set()
    sig_pages = sig_pages if sig_pages is not None else signature_pages(pages)
    links = links if links is not None else companion_links(pages)
    look_of, look_pages = looks if looks is not None else unit_looks(pages, links)
    n = len(pages)
    min_pages = max(2, math.ceil(s.repeat_ratio * n)) if n > 1 else 10 ** 9

    drops: dict[int, set] = {}
    labels: dict[str, str] = {}
    el_ov, sig_ov, regions = ov.elements, ov.signatures, ov.regions

    for p in pages:
        d = set()
        own: dict[str, str] = {}  # the user's explicit choices on this page
        for e in p.elements:
            if e.kind == TEXT:
                # Tiers never remove text; only a selection or the "repeated text" setting does.
                rep = len(sig_pages.get(e.sig, ())) >= min_pages
                labels[e.id] = "text_repeated" if rep else "text"
                drop = s.remove_repeated_text and rep
                o = el_ov.get(e.id) or sig_ov.get(e.sig)
                if not o:
                    for r in reversed(regions):  # the most recently added rule wins
                        if in_region(e.view, r["box"]):
                            o = r["action"]
                            break
                if o:
                    own[e.id] = o
                    drop = o == "remove"
                if drop:
                    d.add(e.id)
                continue
            white = e.lum > WHITE_LUM  # raster images have lum=0.5, so this only affects fills/strokes/masks
            visual = e.kind in (FILL, IMAGE, SHADING)
            is_bg = visual and not white and e.area >= s.background_coverage
            look = look_of.get(e.id)
            is_rep = (not white and e.area >= REPEAT_MIN_AREA
                      and max(len(sig_pages.get(e.sig, ())), len(look_pages.get(look, ()))) >= min_pages)
            is_large = visual and not white and e.area >= s.large_threshold

            f = img_feats.get(e.sig) if e.kind == IMAGE else None
            # Dark photos (machines, cars) fool the tile test; real text images are mostly paper.
            text_img = bool(f) and f["text"] >= TEXT_IMAGE and f.get("ink", 0.0) < PHOTO_INK
            if white:
                label = "white"
            elif text_img:
                label = "text_image"
            elif is_bg:
                label = "background"
            elif is_rep:
                label = "repeated"
            elif is_large:
                label = "large"
            else:
                label = "other"
            labels[e.id] = label

            drop = (
                (s.remove_backgrounds and is_bg)
                or (s.remove_repeated and is_rep)
                or (s.remove_large_images and is_large and e.kind == IMAGE)
                or (s.remove_large_shapes and is_large and e.kind != IMAGE)
                or (s.remove_all_graphics and not white)
            )
            if text_img and s.keep_text_images:
                drop = False
            o = el_ov.get(e.id) or sig_ov.get(e.sig) or (sig_ov.get(look) if look else None)
            if o:
                own[e.id] = o
            if o == "remove":
                drop = True
            elif o == "keep":
                drop = False
            if e.id in forced_keep and el_ov.get(e.id) != "remove":
                drop = False
            if drop:
                d.add(e.id)
        _follow(links.get(p.index, ()), d, own, labels, forced_keep)
        if d:
            drops[p.index] = d
    return drops, labels
