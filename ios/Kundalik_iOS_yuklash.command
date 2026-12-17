#!/bin/bash
# «Электрон кундалик» iPhone → App Store Connect (TestFlight).  Kanz_iOS_yuklash.command усулида.
# ФАҚАТ ЭГА ИШГА ТУШИРАДИ ва фақат «ҳа»дан кейин: Finder'да икки марта босинг.
# Олдин: Xcode → Settings → Accounts да Apple ҳисобингизга кирган бўлинг; App Store Connect'да илова очилган бўлсин.
# Нима қилади: 1) саҳифани илова ичига нусхалайди  2) текширади  3) имзони текширади  4) App Store имзоли архив  5) юклайди.
# Парол ёки «Allow» сўралса — уни фақат эга ўзи ёзади/босади. Ҳеч қандай калит ёки код бу файлда йўқ.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
cd "$(dirname "$0")" || exit 1
IOS="$(pwd)"; TEAM="7LBK5Z29ND"; BUNDLE="uz.madrasa.kundalik"; VER="1.0.0"
PROJ="$IOS/xcode/App/App.xcodeproj"; OUT="$IOS/build_yuklash"; mkdir -p "$OUT"
LOG="$OUT/log.txt"; RES="$OUT/NATIJA.txt"; : > "$LOG"; echo "BOSHLANDI $(date '+%F %T')" > "$RES"
step() { echo; echo "▶ $*"; echo "=== $* === $(date '+%T')" >> "$LOG"; }
ok()   { echo "   ✓ $*"; echo "OK: $*" >> "$RES"; }
fail() { echo; echo "❌ ХАТО: $*"; echo "XATO: $* ($(date '+%T'))" >> "$RES"; grep -E "error:" "$LOG" | tail -8
         echo; echo "Ойнани ёпинг ва Claude'га «хато чиқди» деб ёзинг (build_yuklash/log.txt)."; exit 1; }

step "1/5 Саҳифа илова ичига"
bash "$IOS/yangila_www.sh" >> "$LOG" 2>&1 || fail "yangila_www.sh ишламади"
npx cap sync ios >> "$LOG" 2>&1 || fail "cap sync ишламади (npm install қилинганми?)"
ok "www → xcode/App/App/public"

step "2/5 Текширув"
P="$IOS/xcode/App/App/public/index.html"
grep -q "const NAT=" "$P" || fail "саҳифада iPhone қатлами йўқ"
grep -q "zgpicquoidqomtoygfuz.supabase.co/functions/v1/api" "$P" || fail "саҳифа ҳақиқий серверга қаратилмаган"
grep -q "DEVELOPMENT_TEAM = $TEAM;" "$PROJ/project.pbxproj" || fail "лойиҳада Team ID йўқ"
grep -q "TARGETED_DEVICE_FAMILY = 1;" "$PROJ/project.pbxproj" || fail "фақат iPhone белгиланмаган"
grep -q "aps-environment" "$IOS/xcode/App/App/App.entitlements" || fail "хабарнома рухсати (entitlement) йўқ"
ok "саҳифа рақами $(grep -o 'const APPV=[0-9]*' "$P" | cut -d= -f2), $(du -sh "$IOS/xcode/App/App/public" | cut -f1)"

BNF="$OUT/build_number.txt"; BN="$(cat "$BNF" 2>/dev/null)"; case "$BN" in ''|*[!0-9]*) BN=2;; esac
# Имзо: Apple Distribution + App Store профили (қўлда). Телефон рўйхати керак эмас. Имзосиз архивга ТУШИЛМАЙДИ.
PROF="Kundalik AppStore"
step "3/5 Имзо текшируви"
security find-identity -v -p codesigning | grep -q "Apple Distribution" \
  || fail "Mac'да «Apple Distribution» сертификати йўқ (Xcode → Settings → Accounts → Manage Certificates → + → Apple Distribution)"
PF=""; for f in "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"/* "$HOME/Library/MobileDevice/Provisioning Profiles"/*; do
  [ -f "$f" ] || continue
  security cms -D -i "$f" 2>/dev/null > "$OUT/p.plist" || continue
  [ "$(/usr/libexec/PlistBuddy -c 'Print :Name' "$OUT/p.plist" 2>/dev/null)" = "$PROF" ] && PF="$f" && break
done
[ -n "$PF" ] || fail "«${PROF}» профили топилмади (developer.apple.com → Profiles → + → App Store Connect → юклаб олиб, икки марта босинг)"
[ "$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:aps-environment' "$OUT/p.plist" 2>/dev/null)" = "production" ] \
  || fail "«${PROF}» профилида Push Notifications йўқ (Identifiers'да белгиланг ва профилни қайта ясанг)"
ok "сертификат ва «${PROF}» профили бор"

step "4/5 Архив, App Store имзоси билан (3–8 дақиқа)"
ARC="$OUT/Kundalik.xcarchive"; rm -rf "$ARC"
xcodebuild -project "$PROJ" -scheme App -configuration Release -destination "generic/platform=iOS" -archivePath "$ARC" \
  CURRENT_PROJECT_VERSION="$BN" MARKETING_VERSION="$VER" DEVELOPMENT_TEAM="$TEAM" \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="Apple Distribution" PROVISIONING_PROFILE_SPECIFIER="$PROF" \
  CODE_SIGN_ENTITLEMENTS="App/App.prod.entitlements" archive >> "$LOG" 2>&1 || fail "архив йиғилмади"
APP="$ARC/Products/Applications/App.app"
codesign -v "$APP" >> "$LOG" 2>&1 || fail "архивдаги илова имзоланмаган"
APS="$(codesign -d --entitlements - --xml "$APP" 2>/dev/null | plutil -extract aps-environment raw -o - - 2>/dev/null)"
echo "TEKSHIRUV: arxivdagi ilova aps-environment = ${APS:-YOQ}" >> "$RES"
[ "$APS" = "production" ] || fail "архивда aps-environment = ${APS:-йўқ} (production бўлиши керак)"
ok "архив имзоланган, aps-environment = production, build $BN"

step "5/5 App Store Connect'га юклаш (2–6 дақиқа)"
cat > "$OUT/ExportOptions.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict><key>$BUNDLE</key><string>$PROF</string></dict>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PL
rm -rf "$OUT/export"
xcodebuild -exportArchive -archivePath "$ARC" -exportOptionsPlist "$OUT/ExportOptions.plist" -exportPath "$OUT/export" >> "$LOG" 2>&1 || fail "юклаш ўтмади (архив тайёр: build_yuklash/Kundalik.xcarchive)"
ok "ЮКЛАНДИ: Электрон кундалик $VER (build $BN) → App Store Connect / TestFlight"
echo $((BN + 1)) > "$BNF"
echo; echo "Тайёр. Ойнани ёпаверинг."
