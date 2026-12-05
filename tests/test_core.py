"""Core engine tests.  Run:  python -m pytest -q

These tests must pass after any change, including changes made with smaller models.
"""
from __future__ import annotations

import io
import sys
from pathlib import Path

import numpy as np
import pikepdf
import pypdfium2 as pdfium
import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))

import make_samples  # noqa: E402

from distill_core import DistillDocument, Overrides, PageOp, Settings, tier_settings  # noqa: E402


def _bytes(pdf: pikepdf.Pdf) -> bytes:
    b = io.BytesIO()
    pdf.save(b)
    return b.getvalue()


@pytest.fixture(scope="module")
def dark():
    d = DistillDocument(_bytes(make_samples.dark_deck(12)))
    d.analyze()
    return d


@pytest.fixture(scope="module")
def light():
    d = DistillDocument(_bytes(make_samples.light_deck(10)))
    d.analyze()
    return d


@pytest.fixture(scope="module")
def beamer():
    d = DistillDocument(_bytes(make_samples.form_deck(8)))
    d.analyze()
    return d


def render(data: bytes, i: int, width=720):
    doc = pdfium.PdfDocument(data)
    page = doc[i]
    w, _ = page.get_size()
    img = page.render(scale=width / w).to_pil().convert("RGB")
    doc.close()
    return np.asarray(img).astype(int)


def reanalyze(data: bytes) -> DistillDocument:
    d = DistillDocument(data)
    d.analyze(workers=1)
    return d


# ----------------------------------------------------------------------------- classification
def test_classes_dark(dark):
    _, labels = dark.decide(Settings(), Overrides())
    cls = {}
    for e in dark.pages[0].elements:
        cls.setdefault(labels[e.id], []).append(e.kind)
    assert "fill" in cls["background"]                     # dark full-page background
    assert "image" in cls["repeated"]                      # logo
    assert "stroke" in cls["repeated"]                     # bottom rule


def test_white_fill_never_removed(light):
    drops, labels = light.decide(tier_settings(3), Overrides())
    for p in light.pages:
        for e in p.elements:
            if labels[e.id] == "white":
                assert e.id not in drops.get(p.index, set())


def test_tier3_leaves_only_text(dark):
    out = dark.export(tier_settings(3), Overrides())
    d2 = reanalyze(out)
    assert sum(1 for p in d2.pages for e in p.elements if e.kind != "text") == 0


def test_ids_are_stable_between_passes(dark):
    """The element removed must be exactly the one chosen in analysis: remove the logo, then re-analyse."""
    logo = next(e for e in dark.pages[0].elements if e.kind == "image")
    ov = Overrides(elements={logo.id: "remove"})
    data = dark.processed_page_pdf(0, Settings(), ov)
    d2 = reanalyze(data)
    kinds = [e.kind for e in d2.pages[0].elements if e.kind != "text"]
    assert "image" not in kinds
    assert len(kinds) == sum(1 for e in dark.pages[0].elements if e.kind != "text") - 1


# ----------------------------------------------------------------------------- text colour
def test_light_text_becomes_black_when_background_removed(dark):
    data = dark.processed_page_pdf(0, tier_settings(1), Overrides())
    img = render(data, 0)
    title = img[15:40, 20:280]  # title area
    assert title.min() < 60, "white title text should have turned black"
    assert img.mean() > 240, "background should be white"


def test_text_on_kept_dark_box_stays_light(dark):
    data = dark.processed_page_pdf(2, tier_settings(1), Overrides())  # page 3: dark red box
    img = render(data, 0)
    box = img[405 - 140:405 - 70, 120:400]
    red = (box[..., 0] > 100) & (box[..., 1] < 60)
    assert red.mean() > 0.5, "box should be kept"
    assert (box.sum(axis=2) > 600).any(), "white text in the box should stay white"


def test_keep_mode_does_not_touch_text(dark):
    data = dark.processed_page_pdf(0, Settings(text_mode="keep"), Overrides())
    assert reanalyze(data).pages[0].elements  # content unchanged
    orig = render(dark.processed_page_pdf(0, Settings(), Overrides()), 0)
    assert np.abs(orig - render(data, 0)).max() < 3


# ----------------------------------------------------------------------------- gray / fade
def test_grayscale(dark):
    data = dark.processed_page_pdf(1, Settings(grayscale=True), Overrides())  # page with a photo
    img = render(data, 0)
    sat = img.max(axis=2) - img.min(axis=2)
    assert sat.max() < 12


def test_image_fade_reduces_ink(dark):
    a = render(dark.processed_page_pdf(1, Settings(), Overrides()), 0)
    b = render(dark.processed_page_pdf(1, Settings(image_fade=0.6), Overrides()), 0)
    region = (slice(405 - 260, 405 - 60), slice(390, 690))
    assert b[region].mean() > a[region].mean() + 30


# ----------------------------------------------------------------------------- manual overrides
def test_override_keep_background(dark):
    bg = next(e for e in dark.pages[0].elements if e.area > 0.9)
    drops, _ = dark.decide(tier_settings(1), Overrides(elements={bg.id: "keep"}))
    assert bg.id not in drops[0]
    assert all(dark.pages[p].elements[0].id in drops[p] for p in range(1, 12))


def test_signature_override_removes_everywhere(dark):
    logo = next(e for e in dark.pages[0].elements if e.kind == "image")
    drops, _ = dark.decide(Settings(), Overrides(signatures={logo.sig: "remove"}))
    assert len(drops) == 12


# ----------------------------------------------------------------------------- forms and rotation
def test_beamer_theme_form_is_deduplicated(beamer):
    out = beamer.export(tier_settings(1), Overrides())
    pdf = pikepdf.open(io.BytesIO(out))
    copies = set()
    for p in pdf.pages:
        for k, v in p.Resources.XObject.items():
            if k.startswith("/DZ"):
                copies.add(v.objgen)
    assert len(copies) == 1
    assert sum(1 for p in reanalyze(out).pages for e in p.elements if e.kind != "text") == 0


def test_rotated_page_view_coordinates(beamer):
    p = beamer.pages[7]
    assert p.rotate == 90 and p.width < p.height
    box = next(e for e in p.elements if e.kind == "fill" and 0.05 < e.area < 0.1)  # 200x80 dark box
    x0, y0, x1, y1 = box.view
    assert x1 - x0 < y1 - y0  # should look vertical once rotated


# ----------------------------------------------------------------------------- page operations
def test_page_ops_and_nup(light):
    ops = [PageOp(3, 90), PageOp(0), PageOp(1)]
    out = light.export(Settings(), Overrides(), ops)
    pdf = pikepdf.open(io.BytesIO(out))
    assert len(pdf.pages) == 3 and int(pdf.pages[0].obj.get("/Rotate", 0)) == 90
    out4 = light.export(Settings(nup=4), Overrides())
    assert len(pikepdf.open(io.BytesIO(out4)).pages) == 3  # 10 pages / 4


def test_ink_estimate_monotonic(dark):
    ov = Overrides()
    vals = [dark.ink_estimate(tier_settings(t), ov)["processed"] for t in range(4)]
    assert vals[0] > vals[1] > vals[2] >= vals[3]


# ----------------------------------------------------------------------------- text selection
@pytest.fixture(scope="module")
def hhn():
    d = DistillDocument(_bytes(make_samples.hhn_deck(6)))
    d.analyze()
    return d


def _text(d, page, needle):
    return next(it for it in d.page_elements(page, Settings(), Overrides())
                if it["kind"] == "text" and it["text"] == needle)


def _dark_pixels(img, view, w=720, h=405):
    x0, y0, x1, y1 = view
    box = img[int(y0 * h):int(y1 * h) + 1, int(x0 * w):int(x1 * w) + 1]
    return int((box.sum(axis=2) < 450).sum())


def test_text_pieces_grouped_into_one_box(hhn):
    footer = _text(hhn, 2, "Prof. Dr. Dieter Maier Winter 26-27")
    assert footer["pages_with_sig"] == 6


def test_same_text_same_place_removed_everywhere_only_there(hhn):
    head = _text(hhn, 0, "Informatik 1")  # top-left corner
    assert head["pages_with_sig"] == 6
    ov = Overrides(signatures={head["sig"]: "remove"})
    for page in (0, 3):
        img = render(hhn.processed_page_pdf(page, Settings(), ov), 0)
        assert _dark_pixels(img, head["view"]) == 0, "top-left title should be removed"
        body = next(it for it in hhn.page_elements(page, Settings(), ov)
                    if it["kind"] == "text" and "Informatik 1" in it["text"] and it["view"][1] > 0.25)
        assert not body["drop"]
        assert _dark_pixels(img, body["view"]) > 50, "'Informatik 1' in the body should stay"


def test_removed_text_keeps_neighbours_in_place(hhn):
    """Removal works by making text invisible: later pieces on the same line must not shift."""
    date = _text(hhn, 1, "22/09/2026")
    prof = _text(hhn, 1, "Prof. Dr. Dieter Maier Winter 26-27")
    a = render(hhn.processed_page_pdf(1, Settings(), Overrides()), 0)
    b = render(hhn.processed_page_pdf(1, Settings(), Overrides(elements={date["id"]: "remove"})), 0)
    assert _dark_pixels(b, date["view"]) == 0
    assert np.abs(a - b)[int(prof["view"][1] * 405):, int(prof["view"][0] * 720):].max() < 3


def test_region_removes_footer_with_changing_page_number(hhn):
    pn = _text(hhn, 0, "Info1 Kapitel 0: Organisation - 1")
    assert pn["pages_with_sig"] == 1 and pn["pages_with_region"] == 6
    drops, _ = hhn.decide(Settings(), Overrides(regions=[{"box": pn["region"], "action": "remove"}]))
    assert all(len(drops[p]) == 1 for p in range(6))


def test_repeated_text_setting(hhn):
    drops, labels = hhn.decide(Settings(remove_repeated_text=True), Overrides())
    removed = {hhn.element_text(e) for p in hhn.pages for e in p.elements if e.id in drops.get(p.index, ())}
    assert {"Informatik 1", "22/09/2026", "Prof. Dr. Dieter Maier Winter 26-27"} <= removed
    assert not any("Kapitel 1" in t for t in removed)


def test_tiers_never_remove_text(hhn):
    drops, _ = hhn.decide(tier_settings(3), Overrides())
    assert not any("-t" in i for v in drops.values() for i in v)


# ----------------------------------------------------------------------------- word counter
def test_word_counts(hhn):
    words = {w["w"]: w for w in hhn.word_counts(Settings(), Overrides())}
    assert words["Informatik"]["n"] == 18 and len(words["Informatik"]["pages"]) == 6
    assert words["22/09/2026"]["num"]
    head = _text(hhn, 0, "Informatik 1")
    after = {w["w"]: w["n"] for w in hhn.word_counts(Settings(), Overrides(signatures={head["sig"]: "remove"}))}
    assert after["Informatik"] == 12  # the 6 in the top left are not counted


# ----------------------------------------------------------------------------- images with text and cropping
@pytest.fixture(scope="module")
def mixed():
    d = DistillDocument(_bytes(make_samples.mixed_deck(4)))
    d.analyze()
    return d


def _image(d, page, min_area=0.2):
    return next(e for e in d.pages[page].elements if e.kind == "image" and e.area > min_area)


def _px(img, x0, y0, x1, y1):  # PDF coordinates (bottom-left) -> 720x405 render region
    return img[405 - y1:405 - y0, x0:x1]


def test_image_content_analysis(mixed):
    shot, table = _image(mixed, 0), _image(mixed, 1)
    fs, ft = mixed.features(shot), mixed.features(table)
    assert ft["text"] > 0.9 and not ft["photos"]
    assert fs["text"] > 0.6 and len(fs["photos"]) >= 2
    assert any(b[0] > 0.6 for b in fs["photos"])  # photos on the right were found


def test_text_images_kept_in_tier3(mixed):
    table = _image(mixed, 1)
    photo = next(e for e in mixed.pages[1].elements if e.kind == "image" and e is not table)
    drops, labels = mixed.decide(tier_settings(3), Overrides())
    assert labels[table.id] == "text_image" and table.id not in drops[1]
    assert photo.id in drops[1]
    s = Settings.from_dict({**tier_settings(3).to_dict(), "keep_text_images": False})
    assert table.id in mixed.decide(s, Overrides())[0][1]


def test_auto_crop_removes_photos_keeps_text(mixed):
    s = Settings(auto_crop_photos=True)
    img = render(mixed.processed_page_pdf(0, s, Overrides()), 0)
    ref = render(mixed.processed_page_pdf(0, Settings(), Overrides()), 0)
    right_photo = _px(img, 450, 260, 610, 380)        # top-right corner of the image (photo)
    assert _px(ref, 450, 260, 610, 380).mean() < 200   # dark/coloured in the original
    assert right_photo.mean() > 250                    # white once cropped
    left_text = _px(img, 30, 250, 300, 380)
    assert (left_text.sum(axis=2) < 300).sum() > 200   # text on the left is still there


def test_rect_keep_crop_and_all_pages(mixed):
    shot = _image(mixed, 0)
    x0, y0, x1, y1 = shot.view
    keep_left = [[x0, y0], [x0 + (x1 - x0) * 0.5, y0], [x0 + (x1 - x0) * 0.5, y1], [x0, y1]]
    ov = Overrides(crops=[{"id": shot.id, "all": True, "mode": "keep", "points": keep_left}])
    for page in (0, 2):
        img = render(mixed.processed_page_pdf(page, Settings(), ov), 0)
        assert _px(img, 330, 20, 610, 385).mean() > 252, "right half should not be printed"
        assert (_px(img, 30, 250, 300, 380).sum(axis=2) < 300).sum() > 200, "left half should stay"


def test_freehand_erase_crop(mixed):
    table = _image(mixed, 1)
    x0, y0, x1, y1 = table.view
    tri = [[x0, y0], [x1, y0], [x0, y1]]  # top-left triangle is erased
    ov = Overrides(crops=[{"id": table.id, "all": False, "mode": "erase", "points": tri}])
    img = render(mixed.processed_page_pdf(1, Settings(), ov), 0)
    ref = render(mixed.processed_page_pdf(1, Settings(), Overrides()), 0)
    tl = _px(img, 40, 280, 140, 330)       # top left: erased
    assert _px(ref, 40, 280, 140, 330).min() < 100 and tl.min() > 240
    br = _px(img, 173, 131, 253, 160)      # below the diagonal ("Beispiele" digits): still there
    assert br.min() < 100


def test_crop_forces_keep(mixed):
    photo = next(e for e in mixed.pages[1].elements if e.kind == "image" and e.area < 0.1)
    x0, y0, x1, y1 = photo.view
    ov = Overrides(crops=[{"id": photo.id, "all": False, "mode": "keep", "points": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]}])
    drops, _ = mixed.decide(tier_settings(3), ov)
    assert photo.id not in drops.get(1, set())
    els = {e["id"]: e for e in mixed.page_elements(1, tier_settings(3), ov)}
    assert els[photo.id]["clips"]["keep"]


# ----------------------------------------------------------------------------- ink warnings
def test_image_ink_measure():
    from PIL import Image

    from distill_core.imgfeat import analyze_image
    assert analyze_image(Image.new("RGB", (200, 200), "white"))["ink"] < 0.01
    assert analyze_image(Image.new("RGB", (200, 200), (40, 40, 40)))["ink"] > 0.8


def test_dark_photo_is_not_protected_as_text_image(mixed):
    table = _image(mixed, 1)
    real = dict(mixed.img_feats[table.sig])
    try:
        # a dark photo that the tile test mistakes for text (cars, machines on lecture title slides)
        mixed.img_feats[table.sig] = {**real, "text": 0.9, "ink": 0.55}
        mixed._decisions.clear()
        drops, labels = mixed.decide(tier_settings(3), Overrides())
        assert labels[table.id] != "text_image" and table.id in drops[1]
    finally:
        mixed.img_feats[table.sig] = real
        mixed._decisions.clear()


def test_ink_report_flags_heavy_pages_and_groups_hotspots(dark):
    r0 = dark.ink_report(Settings(), Overrides())
    assert len(r0["pages"]) == dark.n_pages
    assert r0["heavy"] == list(range(dark.n_pages))           # dark backgrounds on every page
    top = r0["hotspots"][0]
    assert top["pages"] == dark.n_pages and top["share"] > 0.5  # the shared background, grouped once
    assert r0["page_hot"][0]                                 # heavy pages name what to highlight
    r1 = dark.ink_report(tier_settings(1), Overrides())
    assert sum(r1["pages"]) < sum(r0["pages"]) / 2              # removing backgrounds saves most ink
    assert all(h["sig"] != top["sig"] for h in r1["hotspots"])


def test_page_elements_carry_drawing_order(dark):
    els = dark.page_elements(0, Settings(), Overrides())
    zs = [e["z"] for e in els]
    assert zs == sorted(zs) and len(set(zs)) == len(zs)  # layer list sorts by this: higher = on top
    assert any(e["kind"] == "text" for e in els)


def test_ink_summary_does_not_hold_the_document_lock(dark):
    """The page preview needs dark.lock; the ink summary runs for seconds on long decks and must not take it."""
    import threading

    out = {}
    with dark.lock:  # held by "the preview"
        th = threading.Thread(target=lambda: out.update(r=dark.ink_estimate(tier_settings(1), Overrides())))
        th.start()
        th.join(timeout=60)
    assert "r" in out and out["r"]["saving"] > 0


# ----------------------------------------------------------------------------- companions
@pytest.fixture(scope="module")
def companions():
    """A picture with a PowerPoint-style shadow image under it, an icon (fill + outline + centred "E"),
    two icons side by side whose letters are one text box, a yellow highlight filled by a formula and a
    black bracket around a digit."""
    from PIL import Image

    pdf = pikepdf.new()
    fnt = pdf.make_indirect(pikepdf.Dictionary(
        Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica,
        Encoding=pikepdf.Name.WinAnsiEncoding, FirstChar=32, LastChar=255, Widths=pikepdf.Array([556] * 224)))
    shadow = make_samples.jpeg_image(pdf, Image.new("RGB", (60, 80), (150, 150, 150)))
    c = "q 1 1 1 rg 0 0 720 405 re f Q\n"
    c += "q 144 0 0 214 300 20 cm /Shadow Do Q\nq 136 0 0 206 303 26 cm /Photo Do Q\n"
    icon = "q 1 0.6 0.1 rg {x} 200 28 28 re f Q q 0.8 0.3 0 RG {x} 200 28 28 re S Q\n"
    c += icon.format(x=650) + make_samples.text(660, 209, 14, "E", (1, 1, 1))
    c += icon.format(x=600) + icon.format(x=634) + make_samples.text(610, 209, 14, "E   E", (1, 1, 1))
    c += "q 1 1 0 rg 100 100 60 20 re f Q\n" + make_samples.text(103, 105, 16, "x+y=z", (0, 0, 0))
    c += "q 0 0 0 rg 100 300 26 40 re f Q\n" + make_samples.text(108, 312, 16, "0", (0, 0, 0))
    make_samples.add_page(pdf, c, {"Shadow": shadow, "Photo": make_samples.photo(pdf, 1)}, fnt)
    d = DistillDocument(_bytes(pdf))
    d.analyze(workers=1)
    return d


def _at(d, kind, x, y):
    """The smallest element of that kind whose box holds the PDF point (x, y)."""
    els = [e for e in d.pages[0].elements
           if e.kind == kind and e.bbox[0] <= x <= e.bbox[2] and e.bbox[1] <= y <= e.bbox[3]]
    return min(els, key=lambda e: e.area)


def test_removing_a_picture_takes_its_shadow(companions):
    photo, shadow = _at(companions, "image", 370, 120), _at(companions, "image", 302, 22)
    assert photo.id != shadow.id
    drops, _ = companions.decide(Settings(), Overrides(elements={photo.id: "remove"}))
    assert {photo.id, shadow.id} <= drops[0]
    # a tier that catches only the (larger) shadow takes the picture too; a "keep" on one keeps both
    drops, _ = companions.decide(Settings(remove_large_images=True, large_threshold=0.105), Overrides())
    assert {photo.id, shadow.id} <= drops[0]
    drops, _ = companions.decide(tier_settings(2), Overrides(elements={shadow.id: "keep"}))
    assert not {photo.id, shadow.id} & drops.get(0, set())


def test_removing_an_icon_takes_its_outline_and_letter(companions):
    fill, stroke, letter = (_at(companions, k, 664, 214) for k in ("fill", "stroke", "text"))
    drops, _ = companions.decide(Settings(), Overrides(elements={fill.id: "remove"}))
    assert {fill.id, stroke.id, letter.id} <= drops[0]
    tier3 = companions.decide(tier_settings(3), Overrides())[0][0]
    assert letter.id in tier3  # a tier removing the whole icon takes its letter, but no other text
    assert _at(companions, "text", 110, 110).id not in tier3
    pair = _at(companions, "text", 614, 214)
    assert pair.id == _at(companions, "text", 645, 214).id  # "E   E" is one box over two icons
    drops, _ = companions.decide(Settings(), Overrides(elements={_at(companions, "fill", 612, 214).id: "remove"}))
    assert pair.id in drops[0] and _at(companions, "fill", 646, 214).id in drops[0]


def test_highlight_and_bracket_do_not_take_the_text(companions):
    for x, y in ((130, 110), (102, 302)):
        g = _at(companions, "fill", x, y)
        drops, _ = companions.decide(Settings(), Overrides(elements={g.id: "remove"}))
        assert drops[0] == {g.id}


def test_icon_placed_differently_on_every_page_repeats():
    """A link icon wandering across the slides is a repeated theme element; an equally sized plain
    rectangle (a formula frame) wandering the same way is not."""
    pdf = pikepdf.new()
    fnt = make_samples.font(pdf)
    for i in range(4):
        x, y = 500 + 30 * i, 40 + 50 * i
        c = "q 1 1 1 rg 0 0 720 405 re f Q\n"
        c += f"q 1 0.6 0.1 rg {x} {y} 28 28 re f Q q 0.8 0.3 0 RG {x} {y} 28 28 re S Q\n"
        c += make_samples.text(x + 10, y + 9, 14, "E", (1, 1, 1))
        c += f"q 0.2 0.3 0.8 rg {100 + 40 * i} {300 - 30 * i} 28 28 re f Q\n"
        make_samples.add_page(pdf, c, {}, fnt)
    d = reanalyze(_bytes(pdf))
    drops, labels = d.decide(tier_settings(1), Overrides())
    for p in range(4):
        icon = [e for e in d.pages[p].elements if e.kind != "text" and e.bbox[0] >= 499 and e.lum < 0.95]
        letter = next(e for e in d.pages[p].elements if e.kind == "text")
        frame = next(e for e in d.pages[p].elements if e.kind == "fill" and 0.2 < e.lum < 0.4)
        assert len(icon) == 2 and all(labels[e.id] == "repeated" and e.id in drops[p] for e in icon)
        assert letter.id in drops[p]  # the letter goes with its icon
        assert labels[frame.id] == "other" and frame.id not in drops[p]
    # "remove on all pages" from the menu uses the look the page list reports
    item = next(e for e in d.page_elements(2, Settings(), Overrides()) if e["kind"] == "fill" and 0.5 < e["lum"] < 0.9)
    assert item["pages_with_sig"] == 4
    drops, _ = d.decide(Settings(), Overrides(signatures={item["sig"]: "remove"}))
    assert all(len(drops[p]) == 3 for p in range(4))
