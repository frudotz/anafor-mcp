# Değişiklik Günlüğü

Biçim: [Keep a Changelog](https://keepachangelog.com/tr/1.1.0/) · Sürümleme: [SemVer](https://semver.org/lang/tr/) (0.x döneminde küçük sürüm kırıcı olabilir).

## [Yayımlanmamış]

- Yönetici birleştirmede inceleyici bağımsızlığı sağlayıcıya göre (#137): işin sağlayıcısı adaptörden ve modelden belirlenir; inceleyicinin sağlayıcısı yöneticininkinden (`admin_merge_exception.manager_provider`) ve görevin geliştirici işlerininkinden (devralma dahil) farklı olmalı; bilinmeyen sağlayıcı, geliştirici oturumunu sürdüren inceleme ve devralan yöneticinin inceleyici olması reddedilir. PR'daki her commit görev kabulünde denetim kaydına yazılan bir iş commit'ine ya da görev dalı birleşmesine bağlanmalı. İnceleme işi, işçi verilmezse farklı sağlayıcıya yönlendirilir.
- Güvenilir MCP kaydı takip düzeltmeleri (#133 düşük seviye bulgular): Windows ortam anahtarları büyük/küçük harf duyarsız; `--bayrak=yol` değerleri dosya argümanı sayılır; komut yapısal izin listesine uymalı (kaynaktaki çalıştırılabilir dosya ya da `<yorumlayıcı> <kaynaktaki betik>`; betikten önce bayrak, sarmalayıcı ve listede olmayan yorumlayıcı reddedilir); projenin atasını gösteren bağ reddedilir; `ext` bayrakları yalnız `--` öncesinden okunur. Belgeler: yorumlayıcı doğrulaması ve bağ hatalarının geçici etkisi.
- Yönetici birleştirmede inceleme bir Anafor inceleme işinden gelir (#119, adım 3): `review_job_id` zorunlu; iş aynı göreve ait, tamamlanmış ve geliştiricilerden farklı işçi tarafından yapılmış olmalı. İncelenen ağaç iş başlarken kaydedilir ve iş bitince yeniden denetlenir (`job_dispatch` `review_base`, ör. `origin/main`): başta ve sonda aynı HEAD = birleştirilecek commit, commit edilmemiş değişiklik yok, incelenen aralık PR'ın GitHub birleştirme tabanını kapsar; sonradan gelen her commit incelemeyi geçersiz kılar. İnceleme işe ayrılmış bir worktree'de (`workspace: "worktree"`) ve aynı sırada başka işle paylaşılmadan çalışmalı. Çözülmemiş seviye tüm görevlerde aynı HEAD üzerindeki inceleme işlerinden hesaplanır (seçilen işten ya da görevden değil); `critical_count` ya da bilinmeyen seviye kritik, karşılanmamış kabul ölçütü en az medium sayılır; süren inceleme beklenir; inceleme geçmişi zincirli denetim kaydından okunur (inceleme başlarken ve bitince yazılır). Açık bulgular (politika sınırının üstü) iptal, zaman aşımı, yeni görev ya da yeni PR ile kaybolmaz; PR'la ilişkili olanlar (aynı görev, ata commit, aynı dosya) düzeltme sonrası yetkiye esas inceleme `prior_job_ids` ile yeniden denetleyene kadar engeller, kapanış yetki kaydına yazılır; ilişkisiz PR'ların bulguları ne engeller ne kapanır. Sonuçsuz biten inceleme başarılı sayılmaz; aynı işçi ve aynı gönderimle, `retry_reason` ile yeniden çalıştırılır; PR'la ilişkili ikiden fazla sonuçsuz inceleme (kullanım limiti hariç, her görev) yönetici istisnasını kapatır; yalnız dosya örtüşmesiyle ilişkili bulgu engeller ama kapanmaz; devredilen inceleme sonuçsuz sayılmaz. Kullanıcı onayı bu kuralları aşmaz. Düşük beyan ret.
- Güvenilir MCP sunucuları (#110 A1): Codex işlerinde MCP araçları yalnız kullanıcı kapsamlı güven kaydına (`~/.anafor/mcp-trust.json`) dayanarak otomatik onaylanır. Kayıt yalnız etkileşimli `anafor ext trust` ile ve taze temiz taramayla oluşur. Her işte komut, çalıştırılabilir dosya, dosya argümanları ve bağımlılıklar dahil kaynak ağacı doğrulanır; değişen kayıt kalıcı olarak geçersiz olur. Onay yalnız listelenen araçlara (`enabled_tools` + araç başına `approve`) ve isteğe bağlı rollere. Proje içi kaynaklar güvenilir sayılmaz, mevcut denetimle çalışır. Geri alma: `workers.codex.mcp_trust: false`.
- Yönetici birleştirme istisnası GitHub verisiyle doğrulanır (#119, adım 1–2): `pr_number` zorunlu; PR durumu, hedef dal, HEAD commit ve çatal bilgisi `gh` ile okunur; zorunlu kontroller deponun kural kümelerinden (yoksa dal korumasından) okunur ve HEAD üzerinde `success` olmalı. Beyan çelişirse ya da GitHub okunamazsa ret. Uygulamaya sabitlenmiş kontrollerde yalnız o uygulamanın çalıştırmaları sayılır, aynı adlı başka iş sonucu gölgeleyemez; kuyruktaki yeniden çalıştırma beklemede sayılır. Doğrulanan olgular denetim kaydına yazılır ve birleştirme kaydı yetki verilen tam HEAD SHA’ya bağlanır (`--match-head-commit`).
- Denetim kaydı kilidinde sahiplik doğrulaması (#131 izleme): kilit sahibinin süreç kimliği ve makinesini taşır; yalnız sahibi çökmüşse hemen, canlıysa ancak 30 sn askıda kaldıktan sonra devralınır. Sahiplik yazılamazsa boş kilit kalmaz. Belgeler: hash zinciri kurcalamayı tespit edilebilir kılar, değiştirilemez kayıt sağlamaz.
- Denetim kaydı hash zinciri (#119, adım 6): `operations.jsonl` kayıtları önceki satırın özetini `prev_sha256` alanında taşır; eşzamanlı yazıcılar için kısa dosya kilidi. `anafor doctor` zinciri doğrular (`AUDIT_CHAIN_OK` / `AUDIT_CHAIN_BROKEN`). Kurcalamayı görünür kılar, engellemez; eski kayıtlar zincir öncesi sayılır.
- İncelemede doğrulama komutları (#110 A1, K4): `review.verify_commands: true` (varsayılan kapalı, yalnız `.anafor/config.json` içinden) salt okunur inceleme ve analiz işlerine doğrulama komutlarını verir (`test_command`, `test`, `lint`, `typecheck`, `format:check`). Yalnız OS sandbox'ı etkin işçilere (Codex, `os_sandbox` etkin cirak); cirak'a birebir izin kuralı olarak. İşin yazdığı dosyalar `verify_writes` olayı ve uyarıyla raporlanır.
- Codex onay politikası (#110 A1): her işe `approval_policy="never"` açıkça verilir; `user_config: inherit` ile kullanıcının onay ayarı headless işlerde sessiz retlere yol açmaz. Sandbox gevşemez. Geri alma: `workers.codex.explicit_approval: false`. `runtime_config` içinde `approval`.
- İşe özgü ağ izni (#105, #110 A1): `job_dispatch` `network: true` ile Codex işine yazılabilir çalışma alanında ağ erişimi verir (`sandbox_workspace_write.network_access=true`). Codex'te varsayılan kapalı ve karar her zaman açıkça verilir (`inherit` dahil). Karar her iş için `network` olayına yazılır (devir, düzeltme ve otomatik devam işleri dahil); uygulanamadığında (salt okunur alan, cirak, Antigravity) uyarı döner. Ağ gerçekten açıkken iş emrine, Sınırlar'daki ağ maddesinin yerine geçen ve uzak yazmayı yasaklayan bir kural eklenir. cirak ve Antigravity'nin ağı Anafor tarafından denetlenmez. **Yükseltme notu:** `workers.codex.user_config: inherit` kullanıp Codex ayarında `network_access = true` olanlarda Codex yazma işleri artık ağsız çalışır; ağ gereken işte `network: true` verin.
- Metrik boyutları ve kesinti kaynakları (#110, #122): `anafor metrics --by role|difficulty|model|os|config` sonuçları görev türü, zorluk, model, işletim sistemi ve çalışma yapılandırmasına göre gruplar. Kesintiler sandbox, yetkilendirme, ortam, kota, zaman aşımı, adaptör ve model/görev kaynaklarına ayrılır. İş başında `runtime_config` olayı yazılır; `runtime` olayı işletim sistemini de taşır.
- Sağlayıcılar arası metrikler (#110, #122): `anafor metrics` Codex, cirak ve Antigravity için tamamlanma, kabul, düzeltme isteği, otomatik kontrol, olay tabanlı ve beyana dayalı M3, medyan süre ve token, müdahale sıklığını ayrı ayrı gösterir. Olay tabanlı M3 sağlayıcının ham akışından okunur. İş başında yazılan `runtime` olayı geçmiş (`historical`) ve yeni sürüm (`current`) kohortlarını ayırır.
- Yetki gözlemi (#110 A0): `anafor permissions --workers` işçi başına kesintileri ve sağlayıcı reddi sınıflarını (sandbox, onay, ağ, MCP, izin, araç eksik, görev) ve M3 oranını gösterir; her iş sonunda `authorizations.jsonl`'a gözlem satırı yazılır. Davranış değişmez.
- Antigravity (ADR-0010, 2026-12-08; #122): Google'ın 2026-12-01 koşullarına göre headless alt ajan olarak izinli. `accept_terms_risk` kalktı; yalnız yerel `.anafor/config.json` → `workers.antigravity.enabled` açar (depo yapılandırması açamaz). Yalnız `gemini-*` modelleri; üçüncü taraf modeller reddedilir. **Güvenlik:** agy için doğrulanmamış `sandbox: native` bildirimi `none` yapıldı; `security.require_os_sandbox` açıkken agy yazma işi almaz. **Yükseltme notu:** yerel yapılandırmasında daha önce yalnız `enabled: true` olan kullanıcılarda Antigravity artık etkin olur. Git tarafından izlenen `.anafor/config.json` depo içeriği sayılır; Antigravity açma, agy ikilisi, komut izinleri ve `user_config: inherit` ondan alınmaz. agy ikilisi ve komut izinleri `anafor.config.json`'dan da alınmaz.
- Yetenek profilleri (#108, deneysel): kayıtlı eklentilere maliyet, yarar ve görev imzası profili (`anafor ext profile`); `extensions.capabilities.mode: "advise"` her dağıtımda saf çözümleyicinin kararını `capabilities` iş olayına yazar. Varsayılan `off`; uygulama modu benchmark sonrasına bırakıldı.
- Eklenti paketlerinin güvenlik taraması (#109, ADR-0023): `anafor ext adopt-bundle` kurulu Claude Code eklenti paketini SkillSpector ile tarar ve içerik özetiyle kaydeder. cirak işçisinde izinli paketler yalnız kayıtlı ve değişmemişse açılır (fail-closed); kullanıcının oturumuna dokunulmaz. `anafor ext check --deep` tam özet karşılaştırır; `extensions.bundles: "off"` kapıyı kapatır.
- Korunan durum (#110): yetki ve ayar dosyaları temel kayıtla (`.anafor/protected-baseline.json`) korunur. Farklı dosyalarla yetki kararı verilmez ve iş başlatılmaz; kayıtta olmayan grant'ler yok sayılır; iş süresince yapılan değişiklikler geri yüklenip iş başarısız sayılır. Meşru yazıcılar kaydı yalnız kendi yolları için günceller. Kullanıcı değişikliği `anafor protect accept --yes` ile kabul eder; elle düzenlenen ayar dosyaları bu kabulden sonra geçerli olur. `security.require_os_sandbox` yazma işlerini yalnız OS sandbox'ı garantili işçilere verir. cirak macOS ve Linux'ta Claude Code sandbox'ı ile çalışır (`workers.cirak.os_sandbox`). Benchmark ve test denetim kayıtları ayrı dizine yazılır; `doctor` fark ve geçici dizin uyarısı verir.
- `admin_merge_exception` politikası: tek depoda insan incelemesi yerine bağımsız ajan incelemesiyle kontrollü yönetici birleştirmesi. Diğer kapılar korunur, işçiler kullanamaz, her işlem inceleme ve test kanıtıyla denetim kaydına yazılır.
- Yönetici kancası paket yöneticisi değişikliklerini tutarlı engeller; doğrulanmış güncellemeler kurulum betiklerini devre dışı bırakır, sürüm paketi üretim bağımlılıklarını içerir.
- Hook'lar hafif giriş noktası `dist/cli/hook.js` ile çalışır: araç çağrısı başına gecikme ~460 ms'den erken dönüşte ~50 ms'ye, karar yolunda ~75 ms'ye indi (Windows, Node 24). Eski `main.js hook <olay>` komutu çalışmaya devam eder; yeni komut `anafor setup` ile kurulur (#111).
- cirak işçisi `isolate` modunda kullanıcının ve projenin Claude Code eklentilerini (ajan tanımları ve hook'larıyla) oturumluk `--settings` ile yüklemez; `workers.cirak.plugins` ile izin listesi verilebilir. `telemetry`, `plugin-authoring` ve `verbs` yerleşikleri kapanır; `privacy` ve `agents-md` açık kalır. Ölçüm (haiku, 3 görev × 3): girdi token'ı −%5,9, maliyet −%14, süre −%20, başarı 9/9 (#107).
- İşçi koruması: Anafor eklentisi işçide yüklenmez; yerine hafif `worker-guard` hook'u eklenti kapısı kurallarını işçide de uygular ve işçinin `.anafor/` yetki ve durum dosyalarını değiştirmesini engeller (#107). Korumanın proje kökü işçi başlatılırken sabitlenir (`ANAFOR_GUARD_ROOT`), işçinin çalışma dizininde `.anafor/` yaratılamaz, koruma hata durumunda reddeder ve giriş noktası yoksa işçi başlatılmaz.
- Codex işçisi `isolate` modunda yalnız projenin kendi skill'lerini görür; yerleşik, eklenti ve kullanıcı skill'leri oturum için kapatılır. Ölçüm (codex-cli 0.174.0, n=3): skill 18 → 1, ilk tur girdi token'ı 15.344 → 13.730 (−%10,5) Kapatma listesi Windows komut satırı sınırını aşmaz; aşan ya da `%`/`!` içeren yollar açık kalır ve uyarılır. Ev dizini depo olduğunda `~/.agents/skills` proje skill'i sayılır (#112).
- İşçi iş emri ADR-0024 çalışma ilkesini taşır: görev kapsamındaki düşük riskli ve geri alınabilir işlemler onay beklemeden yapılır; ağ gerektiren adım yalnız projenin kendi komutlarıyla denenir (geçici HTTP istemcisi ya da curl/wget yerine başka araç yok); yetki dışı ya da ciddi riskli her işlem atlatılmaz, `blockers` alanına yazılır (#105, #110).
- İş emrinde başlık, sınırlar ve rol satırı iki kez ekleniyordu; tekrar kaldırıldı (implementation işi başına ~1.000 karakter, ~250 token).

## [0.10.0] - 2026-11-20

### Eklenenler
- Yarım kalan implementation işini aynı oturumla otomatik devam ettirme; `auto_continue.max` ile ayarlanır (#98).
- `job_dispatch`, aynı dosyalara dokunan başka bir açık görev varsa çakışma uyarısı verir (#100).
- `job_result` yanıtında `tests_verification`: işçinin test iddiası auto_check ile karşılaştırılır (#99).

### Değişenler
- Yönetici modu, proje dışındaki `cd <dizin> && ...` komutlarını engellemez (#97).
- Kabul edilen ya da kapatılan görevlerin bekleyen işleri otomatik kapanır; bayat düşük bulgular ayrı listelenir (#99).
- Kanıt yollarındaki `:satır`, `#Lx` ve açıklama ekleri ayıklanır (#100).

### Düzeltilenler
- Review/analysis işlerinde yanlış `job_diff` uyuşmazlık uyarısı kaldırıldı (#99).
- PR atfı yedeği `.gitignore`'a eklenir (#96).

### Geçiş notu
- Otomatik devam varsayılan olarak açıktır (en fazla 1 kez); kapatmak için `auto_continue.enabled: false` ayarlayın.

## [0.9.0] - 2026-11-20

### Eklenenler
- İşçi eşzamanlılığı doluyken işleri kalıcı kuyruğa alma (#89).
- Rol failover desteği (#90).
- Döngü kurtarma `anafor loop recover` ve isteğe bağlı bekçi `anafor loop watchdog` komutları (#92).
- Döngü bitince isteğe bağlı kapatma için `--shutdown-on-finish` (#93).
- PR atıfı için `anafor attribution` komutu (#94).

### Değişenler
- Limit uyarısı döngüde “büyük iş başlatma”, döngü dışında “uyar ve onay iste” der (#89).
- İşçi güvenlik kuralları ve failover metinleri i18n kapsamına alındı (#91).

### Düzeltilenler
- Windows'ta alt süreç konsol pencereleri gizlendi (#87).
- Test geçici dizin temizliğinde Windows kilit toleransı artırıldı (#88).

### Geçiş notu
- `dispatch`, eşzamanlılık doluyken hata vermek yerine `queued` döndürür.
- Failover varsayılan olarak açıktır; kapatmak için `failover.enabled: false` ayarlayın.
- Döngü kurtarma varsayılan olarak açıktır; kapatmak için `loop.recover_on_crash: false` ayarlayın.

## [0.8.0] - 2026-11-19

### Eklenenler
- **Yalın headless beyin:** `anafor run/loop` varsayılan olarak yalın çalışır; araç profili ile `brain.model`/`brain.effort` yapılandırması eklendi (#74).
- **İş sonrası otomatik doğrulama:** `auto_check` ve `job_result` diff özeti eklendi (#75).
- **İşçi ortamı ve inceleme:** işçi ortam yoklaması ve çalışma ortamı notu, kanıtı yeniden kullanma ve odaklı inceleme emri eklendi (#77, #78).
- **İzin analizi:** `anafor permissions` reddedilen izinleri ölçer ve dar kapsamlı allow önerileri sunar (#84).
- **Model uzmanlık sıralaması:** yönlendirme için model uzmanlık ipuçları eklendi (#82).

### Değişenler
- Standard görevler kabulden önce bağımsız inceleme gerektirir; inceleyici `review.worker`/`review.model` ile ayarlanır (#79).
- İnceleme bulguları varken kabul engellenir (#80).
- İş emri tamamlama, rapor dili ve inceleyici karar kuralları netleştirildi (#81).
- İşçi güvenlik ve sandbox kuralları güncellendi (#78, #85).
- README yenilendi (#76).

### Düzeltilenler
- Ortam yoklamasında stdin/JSON, başarısız sonuçlu işlerde devralma ve kabul commit'inde `.anafor-tmp` dışlama düzeltildi (#78).
- İşçi sandbox'ındaki kararsız test düzeltildi (#83).

### Geçiş notu
- Standard görevler artık kabulden önce inceleme ister; eski davranış için `review.require_for: 'none'` ayarlayın.
- `anafor run/loop` beyni varsayılan olarak yalındır; eski davranış için `brain.lean: false` ayarlayın.

## [0.7.0] - 2026-11-19

### Eklenenler
- **Limit uyumlu geliştirme döngüsü:** `anafor loop`; %75 uyarı, %90 duraklama, haftalık %95 sınırı, güvenli nokta, isteğe bağlı `--auto-resume`, aynı oturumda devam, backlog/hedef ve kilit (#69).
- **Döngü araçları ve arayüzü:** MCP araçları `loop_start`/`loop_status`/`loop_stop`, `/anafor:loop`, UserPromptSubmit limit uyarısı, SessionStart döngü özeti ve durum satırında döngü göstergesi (#70).
- **Marka kimliği:** `assets/brand` SVG varyantları, renk token'ları, kılavuz, build/verify/raster betikleri ve README logosu (#71).
- **`anafor init --exclude-local`:** `.anafor/` girdisini `.gitignore` yerine ortak `.git/info/exclude` dosyasına yazar (#72).

### Değişenler
- Antigravity yalnızca açık onayla isteğe bağlıdır (`enabled` + `accept_terms_risk`, yalnızca yerel config); uyarı ve sorumluluk reddi eklendi (#67).
- MCP sunucusu config değişince yeniden yükler (#68).

### Düzeltilenler
- Deep inceleme kapısı, salt okunur inceleyicinin “test çalıştırılamadı” kısmi sonucunu kabul eder; TOML satır içi tablo kenar durumları düzeltildi (#68).
- `evidence_generate` birleştirilmemiş iş worktree'sinde çalışır; kabul kapısı `yol:N-M` kanıt konumlarını çözer (#72).
- İşçi sandbox'ında geçici dizin temizliği `EPERM` hatası düzeltildi (#66).

### Geçiş notu
- Antigravity kullananlar yerel `.anafor/config.json` dosyasında `enabled` ve `accept_terms_risk` vermelidir.

## [0.6.0] - 2026-11-19

### Eklenenler
- **Olay tabanlı bekleme (F30):** `anafor job wait <id…> [--mode any|all] [--timeout] [--silence]`; uzun işler yoklamasız bekler, sessizlik uyarısı işi iptal etmez (ADR-0020, #55).
- **İşçi yalıtımı (F31):** Codex varsayılan olarak kullanıcı yapılandırmasını yok sayar; uygulama bağlayıcıları, web araması ve görsel üretim kapalıdır. Yalnızca model, effort ve Windows sandbox ayarları taşınır; hafif işçi slash komutları kapatır. `workers.<id>.user_config: "inherit"` yalnızca yerel yapılandırmadan kabul edilir. İlk tur girdi token tasarrufu yaklaşık %22 (#59).
- **Resmi Codex limitleri:** `codex app-server` üzerinden `account/rateLimits/read`; rollout yedek okumadır, `anafor limits --refresh` eklendi (#61).
- **Durum satırında işçi limitleri:** Codex 5 saatlik ve haftalık limitler; eski veri soluk, 24 saatten eski veri gizli. `statusline.workers` ile ayarlanır (#62).
- **Belgeler:** kullanım sınırı ve sağlayıcı koşulları bölümü (#60).

### Değişenler
- `claude-lite` işçisinin adı `cirak` oldu; eski ad takma ad olarak çalışır ve bir kez uyarır (#63).
- Tanıtım metinleri model eşlemesi yerine “frontier modeller için orkestrasyon MCP sunucusu” der (#64).
- MCP sunucusu, hook'lar ve CLI proje kökünü aynı sırayla bulur: `ANAFOR_PROJECT_ROOT` → `CLAUDE_PROJECT_DIR` → cwd (#55).

### Düzeltilenler
- Yönetici hook'u tırnak içindeki ve heredoc gövdesindeki `>` işaretini yönlendirme saymaz (#56).
- mcp-e2e testinin Windows temizlik kararsızlığı giderildi (#58).

### Geçiş notu
- Config dosyalarında `claude-lite` varsa `anafor migrate` çalıştırın. Takma ad sayesinde çalıştırılmasa da bozulmaz.

## [0.5.0] - 2026-11-18

### Eklenenler
- **Terminal arayüzü (F28):**
  - `anafor setup` ve `anafor doctor` yeniden tasarlandı: bölümler, kutular, spinner ve evet/hayır soruları. Kullanılan kütüphane: [@clack/prompts](https://github.com/bombshell-dev/clack) 1.8.1 (MIT, kurulum betiği yok).
  - Statusline'da Anafor sürümü, yeni sürüm uyarısı (`⬆ … anafor update`) ve kararlılık önerileri (`⚠ … anafor doctor/setup`) gösterilir.
  - `anafor update [--check]`: son sürümü indirir, SHA256SUMS ile doğrular, kurar ve plugin'i yeniler (#44).
- **Yapay zekâ kurulum rehberi (F25):**
  - `docs/agent-install.md` (İngilizce) ve `llms.txt`.
  - `anafor doctor --json`: kararlı tanılama kodları ve düzeltme komutları (#45).
- **İngilizce dil desteği (F24):**
  - `anafor setup` ilk adımda Türkçe/English sorar; `--lang` ve `ANAFOR_LANG` desteklenir.
  - Çevrilen alanlar: CLI, hook'lar, işçi uyarıları, kapasite ve eklenti mesajları, MCP sunucusu ve araç açıklamaları, işçiye giden iş emri.
  - İngilizce README ile kurulum ve kullanım dokümanları eklendi (#46, #47, #48, #52, #53).
- **Kurulumda abonelik seçimi (F26):** `anafor setup` yapay zekâ aboneliklerini sorar (`--subscriptions`), meta profiline göre rol dağılımını önerir ve projeye uygular (#50).
- **Katkı koruması (F29):**
  - PR diff'ini veri olarak inceleyen kurallar (G01–G19). İş akışı `pull_request_target` ile tetiklenir ve taban daldaki betiği çalıştırır; `guard` artık zorunlu kontrol.
  - `docs/sharing-fixes.md` (doctor ile bulunan düzeltmeleri paylaşma) ve `SECURITY.md` eklendi (#49).
- **Yönetişim:**
  - İki bakımcılı onay ruleset'i (frudotz, RedRiveRR) ve `NOTICE` (AGPL-3.0 §7(b) atıf şartı).
  - `anafor version` çıktısına kaynak ve lisans satırı eklendi.
  - Issue şablonları iki dilli oldu (#51).

### Değişenler
- `anafor setup` proje bağlama sorusunda varsayılan cevap artık "hayır"; `--no-project` eklendi.
- Kurulum adımları: 0 dil · 1 ortam · 2 işçiler · 3 abonelikler · 4 plugin · 5 statusline · 6 proje.
- `anafor version` iki satır yazar (sürüm + kaynak/lisans); yalnızca sürüm için `anafor --version`.

## [0.4.0] - 2026-11-17

### Eklenenler
- **Kapasite modeli ve ipuçları (F20):**
  - `anafor capacity` ve MCP `capacity_status`: hesap başına boş KP (rezerv sonrası), tempo ve dolma süresi.
  - İş başına maliyet, pencerenin işten önceki ve sonraki farkından öğrenilir (EMA + p80).
  - Rol başına kalan iş tahmini ve yönlendirme ipuçları.
  - Rol dağılımı önerisi: `anafor capacity recommend <abonelikler> [--apply]`, meta 2026-Q4 profilinden (#38).
- **Yük dengeleyici (F21):** router, rol zincirini abonelik kapasitesine göre yeniden sıralar. Stratejiler: `balanced`, `protect-brain`, `cheap-first`, `off`. Kararın gerekçesi `job_dispatch` uyarısında ve `route` olayında görünür (#39).
- **Token optimizasyonu (F22):**
  - Önbellek dostu iş emri: sabit önek önde, işe özgü kısım sonda.
  - Devam oturumunda kısa düzeltme emri.
  - `summary` 2000 karakterle sınırlı.
  - `token_profile` ile rol başına effort: Codex `model_reasoning_effort`, claude-lite `--effort`. `workers.<id>.effort` ile işçi bazında ezilebilir.
  - Codex işlerinde `analytics.enabled=false` (#40, #41).
- **SkillSpector eklenti kapısı (F23):**
  - `anafor ext add | add-mcp | adopt | check | list | remove`.
  - HIGH/CRITICAL ve tarama hatası engellenir. CAUTION yalnızca kullanıcının `--accept-risk` onayıyla geçer.
  - Kayıt içerik özetiyle tutulur. PreToolUse hook'u kayıtsız ya da değişmiş skill ve MCP çağrılarını, doğrudan yazmayı ve resmi kurulum komutlarını engeller (`extensions.enforce`).
  - SessionStart ve `anafor doctor` durumu gösterir (#42).

### Değişenler (güncellerken dikkat)
- **Hook matcher'a `Skill|mcp__.*` eklendi.** `anafor setup` ile plugin yenilenince, Anafor projelerinde taranmamış yerel skill'ler (`.claude/skills`, `~/.claude/skills`) ve proje `.mcp.json` sunucuları engellenir. Önce `anafor ext check`, ardından `anafor ext adopt <ad> [--user]` çalıştırın. Geçici olarak kapatmak için: `extensions.enforce: "warn"`.
- **Router artık varsayılan olarak `balancer.strategy: "balanced"`.** İstemiyorsanız `"off"` yapın.
- **İşlere artık varsayılan olarak `token_profile: "balanced"` effort'u geçirilir:** review high, test low. İşçinin kendi varsayılanı için `"off"` yapın.
- **İş emrinin bölüm sırası değişti.** Kimlik bilgisi artık sonda, `## Kimlik` bölümünde.

## [0.3.0] - 2026-11-17

### Eklenenler
- **Lat.md otomatik bağlam:** projede `lat.md/` varsa yeni işlerin emrine `lat search` ile seçilen ilgili bölümler eklenir (lat yoksa yerleşik arama); `memory_context` (#33).
- **Worktree bağımlılık önbelleği:** `worktree_cache`, kilit dosyası aynıysa `node_modules`'ü hardlink ile çoğaltır, `worktree_setup` atlanır (Anafor'da 5003 dosya 3,5 sn; `npm ci` ~9,4 sn) (#34).
- **Makine geneli eşzamanlılık sınırı:** `max_parallel_jobs` (varsayılan 4), runner kiraları `~/.anafor/running/`, `project_status.parallel` (#31).
- **Antigravity terminal komutları:** headless agy için oturumluk birebir komut izinleri (`test_command`, `workers.antigravity.allowed_commands`), reddedilen komut ve çıkış kodu olayları (#32).

### Düzeltilenler
- **Codex Windows `spawn EPERM` kök çözümü:** unelevated sandbox isimli pipe'a izin vermediği için işçi test çalıştıramıyordu. `workers.codex.windows_sandbox: "elevated"` ayarı ve `anafor doctor` teşhisi eklendi; gerçek Codex işiyle doğrulandı (#30).
- Windows'ta npm ile kurulan CLI'lar (uzantısız betik `.cmd`'den önce listelendiği için) kabuksuz başlatılıp ENOENT veriyordu (#33).
- agy `read_file` aracı dosya değişikliği sayılıyordu (#32).

### Değişenler
- `anafor migrate` raporu, `.orchestrator/` içinde yerinde kalan (taşınmayan) eski artefaktları ve eski kilidi listeler (#35).

## [0.2.0] - 2026-11-17

### Eklenenler
- **Yeni işçiler:** `opencode` (API anahtarı, yerel model veya ChatGPT planı), `gemini` (yalnızca API anahtarıyla), `antigravity` (varsayılan kapalı, açık onayla), `local` (OpenAI uyumlu API: Ollama, LM Studio). Hepsi gerçek araçlarla doğrulandı (#14, #23–#27).
- **Terminal CLI:** `anafor chat` (beyin ajanla sohbet, izin sorma, canlı iş takibi), `anafor run "<hedef>"` (headless), `anafor jobs`, `anafor watch`, `anafor roles`, `anafor limits` (#15, #18).
- **Kolay kurulum:** `anafor setup` sihirbazı; kalıcı plugin (`claude plugin install`) ve statusline (#16, #28). Derlenmiş release paketiyle kurulum.
- **Görev devralma:** işçiler tekrar tekrar başarısız olursa yönetici `task_takeover` ile devralır (#12).
- **Limitler:** Codex ve Claude oturum/kullanım pencereleri; limiti dolu işçi atlanır (#13).
- **Otomatik kanıt:** `evidence_generate` (test + gizli bilgi taraması; gitleaks varsa onu da kullanır) (#17, #22).
- **Kanıtla doğrulanmış kabul:** işçi testleri çalıştıramadığında Anafor'un kendi kanıtıyla kabul (#19).
- **İşçi istatistikleri ve uyarlanabilir yönlendirme:** `worker_stats`, `routing_mode: adaptive` (#20; Anafor ile dogfooding yapılarak üretildi).
- `project_status.recently_closed` (#17).

### Düzeltilenler
- **Güvenlik:** varsayılan izinli yollardaki `.anafor/**` yöneticinin işçi worktree'lerini hook'a takılmadan düzenlemesine izin veriyordu (#12).
- **İzolasyon:** bazı işçiler (bun tabanlı opencode) cwd yerine miras `PWD`'yi kullanıp worktree dışına yazıyordu; tüm işçilerde `PWD = cwd` (#24).
- Ev dizinindeki `~/.anafor` proje sanılıyordu; `anafor doctor` istemeden `.anafor/` oluşturuyordu (#15, #16).
- Gemini: parçalı (`delta`) yanıtların birleştirilmemesi, onay modu, kimlik ayarı, Windows çıkış çökmesi (#25).
- `claude-lite` işçisinde `ANTHROPIC_API_KEY` ayıklanır (abonelik yerine API faturalanmasın) (#12).
- `npm install -g github:…` çalışmıyordu; derlenmiş release paketiyle kurulum (#28).

## [0.1.0] - 2026-11-17

### Eklenenler
- MCP sunucusu ve Claude Code plugin'i: görev ve iş yaşam döngüsü, ayrık runner, SQLite durum (#2–#4).
- Codex ve `claude-lite` işçileri; adaptör arayüzü ve ortak uyum testi (#3, #9).
- Yönetici disiplini: PreToolUse hook, `intervene` istisnası (#6).
- Kabul kapıları, `job_diff`, `task_close` (#7).
- Git worktree paralelliği, `task_merge`, `workspace_cleanup` (#8).
- Yönetişim: checkpoint, işlem yetki kapısı, append-only audit, hafıza kilidi, eski `software-orchestrator`'dan göç (#10, #11).
