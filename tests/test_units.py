import pytest

from lumina import adapters, courses, explore, reviews


def test_url_normalization_equivalents():
    canonical = "https://example.com/course/limits?x=1"
    variants = [
        "HTTPS://Example.COM/course/limits?x=1#frag",
        "https://example.com:443/course/limits?x=1",
        "https://example.com/course/limits?x=1#",
    ]
    hashes = {courses.normalize_url(item)[1] for item in variants}
    assert len(hashes) == 1
    assert courses.normalize_url(variants[0])[0] == canonical


def test_url_normalization_keeps_query_and_adds_root_path():
    normalized, _ = courses.normalize_url("http://EXAMPLE.com?q=a")
    assert normalized == "http://example.com/?q=a"


def test_url_normalization_port_and_utf8_hash():
    normalized, digest = courses.normalize_url("https://example.com:8443/课程")
    assert normalized == "https://example.com:8443/课程"
    assert len(digest) == 64 and int(digest, 16) >= 0


@pytest.mark.parametrize("url", [
    "ftp://example.com/x",
    "file:///etc/passwd",
    "http://localhost/x",
    "http://127.0.0.1/x",
    "http://10.0.0.5/x",
    "http://192.168.1.2/x",
    "http://[::1]/x",
    "http://169.254.1.1/x",
    "http://user@0.0.0.0/x",
])
def test_ssrf_rejections(url):
    with pytest.raises(adapters.UrlRejected):
        courses.normalize_url(url)
        adapters.guard_public_url(url)


def test_public_host_allowed():
    assert adapters.guard_public_url("https://example.com/course") is None


def test_compile_paragraphs_headings_and_times():
    text = (
        "# 第一章\n标题下的正文。\n\n"
        "极限：函数趋近的值。\n\n"
        "[0-30] 导数：变化率。\n[30-60] 积分：面积累积。"
    )
    atoms = courses.compile_atoms(text, {"3": ["极限"]})
    assert [atom["ordinal"] for atom in atoms] == [0, 1, 2, 3]
    assert atoms[0]["concept_key"] == "第一章"
    assert atoms[1]["concept_key"] == "极限"
    assert atoms[2]["start_sec"] == 0 and atoms[2]["end_sec"] == 30
    assert atoms[3]["start_sec"] == 30 and atoms[3]["end_sec"] == 60
    assert atoms[3]["requires"] == ["极限"]
    assert atoms[0]["requires"] == []


def test_compile_concept_fallback_and_nfkc_normalization():
    atoms = courses.compile_atoms("ＡＢＣ　ＤＥＦ 这是一个没有冒号的长段落")
    assert atoms[0]["concept_key"] == "abc def 这是一个没有冒号的长段落"[:24]


def test_compile_requires_normalized():
    atoms = courses.compile_atoms("极限：x\n\n导数：y", {"1": [" 极限 ", "概率论"]})
    assert atoms[1]["requires"] == ["极限", "概率论"]


def test_link_title_from_path():
    assert courses.link_title("https://example.org/courses/linear-algebra") == "linear algebra"
    assert courses.link_title("https://example.org") == "example.org"


def test_link_atom_is_untimed_ordinal_minus_one():
    atom = courses.link_atom("linear algebra")
    assert atom["ordinal"] == -1
    assert atom["start_sec"] is None and atom["end_sec"] is None
    assert atom["concept_key"] == "linear algebra"


def test_tokens_split_cjk_chars_and_latin_words():
    assert explore.tokens("极限 asymptote 42，局部！") == ["极", "限", "asymptote", "42", "局", "部"]
    assert explore.tokens("ＡＢＣ") == ["abc"]


def test_voice_quality_bands():
    assert reviews.quality("极限：函数", "") == 0.0
    assert reviews.quality("极限：函数", "极限函数") == 1.0
    assert reviews.quality("极限函数", "极限") == 0.5
    assert reviews.band(0.0) == 1
    assert reviews.band(0.24) == 1
    assert reviews.band(0.25) == 2
    assert reviews.band(0.49) == 2
    assert reviews.band(0.5) == 3
    assert reviews.band(0.84) == 3
    assert reviews.band(0.85) == 4
    assert reviews.band(1.0) == 4


def test_quality_proportional_overlap():
    assert reviews.quality("极限函数的定义", "极限") == round(2 / 7, 6)
    assert reviews.quality("极限函数", "极限") == 0.5
