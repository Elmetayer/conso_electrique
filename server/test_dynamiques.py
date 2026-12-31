"""Tests de la liste des fournisseurs dynamiques : python -m pytest server"""

import pytest

import dynamiques_archive as da

LINK = '<p>&gt; Je consulte l&rsquo;<a href="https://{0}.example/x?a=1&amp;b=2" target="_blank">offre du fournisseur {0} </a></p>'
INTRO = ('<meta property="article:modified_time" content="2026-10-02T08:00:00+00:00" />'
         "<p>Certains fournisseurs proposent des offres à tarification dynamique, c’est-à-dire…</p>"
         "<p>Actuellement, en France, {} fournisseurs proposent des offres à tarification dynamique « pure »</p>")


def test_noms_et_liens():
    d = da.parse(INTRO.format("deux").replace("Certains", "Des") + LINK.format("SOBRY") + LINK.format("FRANK") + '<a href="https://autre.example">CRE</a>')
    assert d["maj"] == "2026-10-02"
    assert d["fournisseurs"] == [{"nom": "FRANK", "site": "https://FRANK.example/x?a=1&b=2"}, {"nom": "SOBRY", "site": "https://SOBRY.example/x?a=1&b=2"}]


def test_fiche_changee_refusee():
    with pytest.raises(ValueError):
        da.parse("<p>Nouvelle page</p>")
    with pytest.raises(ValueError):  # un troisième fournisseur cité sans lien
        da.parse("<p>Actuellement, trois fournisseurs proposent des offres à tarification dynamique</p>" + LINK.format("SOBRY") + LINK.format("FRANK"))
