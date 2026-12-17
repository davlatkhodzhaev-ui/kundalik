#!/bin/bash
# repo/ даги саҳифани iPhone иловаси ичига тайёрлайди (www/). Сайтдаги файлларнинг ўзи ўзгармайди.
# Android/Play файлларига тегмайди: android/, .well-known, manifest ва privacy фақат нусхаланади (privacy иловада ҳам очилади).
set -e
cd "$(dirname "$0")"
R=..
rm -rf www && mkdir -p www
cp "$R/index.html" "$R/privacy.html" "$R/manifest.webmanifest" "$R"/icon-*.png "$R/badge-96.png" www/
cp -R "$R/fonts" www/fonts
# service worker иловада ишламайди (саҳифа уни фақат github.io да ёқади) — www га қўшилмайди
grep -q "const NAT=" www/index.html || { echo "ХАТО: index.html да iPhone қатлами (NAT) йўқ"; exit 1; }
echo "www тайёр: $(du -sh www | cut -f1), саҳифа рақами $(grep -o 'const APPV=[0-9]*' www/index.html | cut -d= -f2)"
