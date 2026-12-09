🇬🇧 English: [usage.md](en/usage.md)

# Anafor kullanım kılavuzu

`anafor permissions [--days N] [--json]` `.anafor/metrics/permissions.jsonl` içindeki retleri oturum/gün, araç ve nedene göre özetler. Bash çağrılarından türetilen dar allow önerileri yalnızca gösterilir; ayarlar değiştirilmez. `anafor doctor` son 7 günün toplamını gösterir.

`anafor permissions --workers [--days N] [--json]` (#110, gözlem) işçi başına iş, tamamlanan ve kesintiye uğrayan iş sayılarını ve kesintilerin sağlayıcı reddi sınıflarını gösterir: `sandbox`, `approval`, `network`, `mcp`, `permission`, `rate-limit`, `tool-missing`, `task`, `other`. Sınıflar sonuçtaki engel, eksik gereksinim, test ve hata metinlerinden çıkarılır ve çakışabilir. Özet düzyazısı yanlış pozitif ürettiği için kullanılmaz. Bitmemiş ve iptal edilen işler sayılmaz. Sonuç üretmeden biten işler (`failed`, `timed_out`, `invalid_output`, `failed_over`) kesinti sayılır. **M3**, bitmiş işler içinde yetki, sandbox ya da ağ nedenli (`sandbox`, `approval`, `network`, `mcp`, `permission`) kesintiye uğramayanların oranıdır. Görev, araç eksikliği ve kota kesintileri M3'ü düşürmez; bunlar tamamlanma oranında görünür. Sınıflar işçinin kendi çıktısından çıkarıldığı için yalnız gözlem amaçlıdır. Her iş bitince `.anafor/audit/authorizations.jsonl` dosyasına bir gözlem satırı yazılır (`mode: observe`). Bu yalnız kayıttır; hiçbir kararı değiştirmez.

`anafor metrics [--cohort historical|current|all] [--by role|difficulty|model|os|config] [--json]` (#110, #122) üç sağlayıcı (Codex, cirak, Antigravity) için aynı ölçütleri gösterir. Her ölçüt ayrı bir başarı kriteridir; biri diğerinin yerine geçmez:

- **Tamamlanma:** işçi sonucunun `completed` olduğu bitmiş işlerin oranı. Genel görev tamamlama ölçüsüdür ve M3'ten bağımsızdır.
- **Kabul** (`approved`, `merged`) ve **düzeltme isteği** (`changes_requested`): yönetici incelemesinden gelen kalite sinyalleri. Yalnız incelenmiş işler üzerinden hesaplanır; incelemeyi bekleyen işler paydaya girmez.
- **Otomatik kontrol:** projenin test komutunun geçme oranı.
- **M3 (olay):** yetki, sandbox ya da ağ reddi görülmeden biten işlerin oranı. Sinyal işçinin beyanından değil, sağlayıcının ham akışından (`.anafor/jobs/<id>/stdout.log`) okunur. Üç sağlayıcı aynı adım modeliyle ölçülür: her komut ya da araç çağrısı bir adımdır. Codex'te `command_execution` ve MCP çağrıları, cirak'ta `tool_use` ile `tool_result` eşleşmesi ve `permission_denials`, Antigravity'de araç adımları (`ERROR` ya da çıktıdaki sıfır olmayan çıkış kodu). Başarısız adımın çıktısındaki hata biçimleri (`Error: EPERM`, `getaddrinfo ENOTFOUND`…) ve ret iletileri sınıflandırılır. Yalnız kurtarılmamış adımlar sayılır: aynı adım sonradan başarılı olduysa sayılmaz. Komutlarda adım anahtarı, kabuk sarmalayıcısı atılmış komuttan çıkarılır: bileşik komutun (`&&`, `||`, `;`) son parçası, boru hattının ilk komutu, bayraklar atlanarak en çok dört sözcük (`npm test` ile `npm test -- --run` aynı, `curl -sS <a>` ile `curl -sS <b>` farklı adımdır). Dosya ve ağ araçlarında anahtar, üç sağlayıcıda da araç adı ile hedeftir (dosya yolu, URL). `warning:` satırları yok sayılır. Ham akışı olmayan ya da biçimi bilinmeyen işçilerin işleri bu ölçümün paydasına girmez; ölçülen iş sayısı parantezde verilir. Sinyal, kesintiye uğrayan işte kurtarılmamış bir ret görüldüğünü gösterir, kesintinin nedenini kanıtlamaz.
- **M3 (beyan):** aynı oran işçinin sonuç metninden; karşılaştırma içindir.
- **Süre ve token:** medyan değerler. **Müdahale:** yönetici müdahalesi (`intervene_start`), aynı görevde ondan önceki 24 saat içinde biten son işe yazılır ve 10 iş başına verilir. Görevsiz müdahaleler bir işe yazılamaz. Yönetici devralma işleri (`director`) sağlayıcı olmadığı için raporda yer almaz.

**Kohort:** bu sürümden itibaren her iş oluşturulurken bir `runtime` olayı (`anafor <sürüm> metrics=1`) yazılır. Bu olayı olan işler `current`, olmayanlar `historical` kohorttadır. Böylece geçmiş verisi ile yeni sürüm altındaki işler, başlatılamadan biten işler dahil, ayrı raporlanır.

**Boyutlar (`--by`):** sonuçlar işçi başına ve seçilen boyuta göre gruplanır: `role` (görev türü), `difficulty` (görevin inceleme düzeyi `lightweight`, `standard`, `deep`; yöneticinin görev açarken verdiği değerlendirme; verilmezse `standard` olduğu için kaba bir yaklaşımdır), `model` (işte etkili olan model: işe atanan, işçi ayarındaki ya da Codex kullanıcı ayarından gelen; eski işlerde yalnız işe atanan, yoksa `default`), `os` (işin oluşturulduğu işletim sistemi) ve `config` (çalışma yapılandırması: sandbox kipi, yapılandırılmış çıktı kipi, Codex Windows sandbox ayarı, kullanıcı ayarı yalıtımı). İşletim sistemi `runtime` olayına, yapılandırma iş başında yazılan `runtime_config` olayına kaydedilir; kimlik bilgisi ya da yol içermez.

**Kesinti kaynakları:** kesintiye uğrayan her iş tek bir kaynağa atanır. Öncelik sırası:

1. `sandbox`: ham akışta kurtarılmamış sandbox ya da dosya izni reddi, ya da Anafor'un OS sandbox zorunluluğu reddi;
2. `authorization`: onay ya da MCP reddi, ya da Anafor'un korunan yetki dosyası reddi;
3. `environment`: ağ hatası, worktree kurulumu, başlatma hatası, başlatılamayan ya da ölen runner, eksik araç;
4. `quota`: kota nedeniyle devir;
5. `timeout`: zaman aşımı;
6. `adapter`: sonuçsuz işçi çıkışı ya da şemayı işçinin kendisi zorladığı (`native`) sağlayıcıda geçersiz çıktı (Anafor adaptörü veya sağlayıcı CLI sorunu);
7. `output`: şemayı işçinin zorlamadığı (`prompted`) sağlayıcıda şema dışı çıktı (çoğunlukla model davranışı);
8. `model`: ortam, sandbox ve adaptör sinyali olmadan sonuçla biten başarısızlık (model ya da görevin kendisi);
9. `unknown`: sınıflandırılamayan.

Anafor'un kendi reddettiği ya da yarıda kestiği işlerde kaynak, kesinti anında yazılan `failure_source` olayından alınır; ileti metnine ve dile bağlı değildir. Bu olaydan önceki eski işlerde ileti metni yedek olarak kullanılır. Kota sinyali (devir ya da beyan edilen oran sınırı) bu olaydan önce gelir; kullanım limiti dolduğu için sıfır olmayan kodla çıkan işçi `adapter` değil `quota` sayılır.

Ham akışı olmayan işlerde işçinin beyan ettiği sınıflar sinyal yerine kullanılır. `model` kaynağı modelin yetersizliğini kanıtlamaz; görevin zorluğunu da içerir. Ölçüm gerçek kullanımda sürekli toplanır, böylece yönlendirme kararları zamanla benchmark dışındaki işlere de dayanabilir. Küçük örneklemler (ör. sağlayıcı başına 10 görev) kesin sıralama değil, ilk doğrulamadır.

Anafor, frontier yapay zekâ modelleri için bir orkestrasyon MCP sunucusudur: yönetici ajan işi planlar, işçilere dağıtır, sonucu inceler ve kabul eder. Hangi modelin hangi rolü üstleneceği yapılandırılabilir. Yönetici kod dosyalarını kendisi düzenlemez; bu kural bir hook ile uygulanır.

## 1. Kurulum

```bash
git clone https://github.com/frudotz/anafor-mcp
cd anafor-mcp && npm install && npm run build
```

Gereksinimler: Node 24+, git, Claude Code ve en az bir işçi:

Kalitenin önemli olduğu orta ölçekli işlerde doğrudan Opus tek ajan daha iyi sonuç verdi (F32); Anafor paralel büyük işler, Claude limiti darboğazı ve yönetişimli akış için.

- Codex CLI (`codex login`)
- Claude Code'un kendisi (`cirak` işçisi için ek kurulum gerekmez)

## 2. Bir projeyi Anafor'a bağlama

```bash
cd /projen                         # en az bir commit'i olan bir git deposu
node /yol/anafor-mcp/dist/cli/main.js init      # .anafor/, policy.json, .gitignore, .mcp.json
node /yol/anafor-mcp/dist/cli/main.js init --exclude-local  # .anafor/ öğesini ortak git info/exclude dosyasına ekler
node /yol/anafor-mcp/dist/cli/main.js doctor    # node, git, sqlite, işçiler
# Windows'ta Codex işi MCP `job_dispatch` ile başlatıldıktan sonra doğrula: `anafor job wait <job-id>; Get-Content .anafor/env-probe.json | ConvertFrom-Json` JSON döndürmelidir.
claude --plugin-dir /yol/anafor-mcp/plugin      # yönetici hook'ları + /anafor:* komutları
```

> `--plugin-dir` kullanıyorsan `.mcp.json`'a gerek yoktur; plugin kendi MCP sunucusunu getirir. Yalnızca MCP istiyorsan (hook olmadan) `claude` yeterlidir.

## 2b. Terminal CLI modu (beyin ajanla konuşma)

Claude Code'u açmadan, Anafor'un kendi terminalinden beyin ajanla konuşabilirsin:

```bash
cd /projen
anafor chat                 # kalıcı oturum (.anafor/brain.json); --new ile sıfırdan
anafor run "hedef"           # yalın beyin oturumu
anafor chat --once "Açık görevleri özetle"     # tek mesaj, etkileşimsiz
anafor jobs [--all]         # görev ve iş panosu
anafor watch                # canlı iş olayları
anafor roles                # beyin ve işçi rolleri
anafor roles set review codex,local,cirak
anafor limits               # işçi oturum/kullanım limitleri
```

- **Beyin**: `anafor chat` resmi `claude` ikilisini kullanıcı ayarlarıyla açar. `anafor run` ve `anafor loop` varsayılan olarak yalın modda yalnız Anafor MCP ve `Read`, `Grep`, `Glob`, `Bash` araçlarını yükler; diğer MCP sunucuları, skill'ler ve slash komutları devre dışıdır.
- Sohbette beyin mesajları, çağırdığı araçlar (`⚙`) ve işçi olayları (`↳`) **canlı** görünür. Sohbet içi komutlar: `/jobs`, `/limits`, `/izinler`, `/cikis`.
- **İzinler:** önceden izinli olmayan bir araç gerektiğinde (ör. `npm test`) beyin, `permission_prompt` aracı üzerinden sana sorar: `[e]vet / [h]ayır / [d]aima`. Yanıt gelmezse istek reddedilir. `--once` modunda istekler otomatik reddedilir. Claude Code ayarlarındaki izin modun (ör. `auto`) geçerlidir; değiştirmek için `--permission-mode manual`.
- Oturum devam eder: `anafor chat` her çalıştığında aynı beyin oturumunu sürdürür.

Headless beyin ayarları `anafor.config.json` içindeki `brain` nesnesindedir. `lean` varsayılanı `true`'dur; `false` eski plugin davranışını açar. `model` ve `effort` isteğe bağlıdır; `anafor run --model MODEL` ve loop için `--model MODEL` config modelini geçersiz kılar.

```json
{ "brain": { "lean": true, "model": "claude-sonnet-4-5", "effort": "medium" } }
```

### Headless mod

```bash
anafor run "Stack sınıfına clear() ekle ve testini yaz" --accept --merge --worker codex
```

Beyin hedefi kullanıcı olmadan baştan sona yürütür: plan → dağıt → incele → (isteğe bağlı) kabul → kanıt → yetki → birleştirme → audit → temizlik. İzin isteyen her şey reddedilir. `--accept` olmadan kabul edilmez, `--merge` olmadan birleştirilmez. Agent SDK gerekmez; resmi `claude` ikilisi kullanılır.

### Geliştirme döngüsü (`anafor loop`)

Döngü, resmi `claude` ikilisiyle tek bir beyin oturumu açar. Her turda yöneticiye
hedefi veya sıradaki backlog maddesini prompt olarak verir; `ANAFOR_LOOP` işaretiyle
tamamlanma, devam veya engel bildirilir. Limit yaklaşınca yeni büyük iş açmak yerine
mevcut işi güvenli noktaya getirmesi istenir.

```bash
anafor loop start "hedef" [--auto-resume] [--max-cycles N] [--until ISO]
anafor loop start --backlog backlog.md [--profile saver|balanced|quality]
anafor loop status
anafor loop pause | resume | stop
```

Ek başlangıç bayrakları: `--accept`, `--merge`, `--model M`; `--detach` döngüyü
ayrık süreçte başlatır. `--accept` ve `--merge` açıkça verilmedikçe kabul veya
birleştirme yapılmaz. MCP'de `loop_start` hedef ya da backlog ile aynı seçenekleri
alır; `loop_status` durumu ve backlog ilerlemesini, `loop_stop` duraklatma veya
durdurmayı sağlar. Claude Code'da `/anafor:loop <hedef>` komutu da `loop_start`
kullanır.

İsteğe bağlı kapanma için `anafor loop start "hedef" --shutdown-on-finish` veya
`loop_start` aracında `shutdown_on_finish: true` kullanın; varsayılan kapalıdır.
`anafor.config.json` içinde `"loop": { "on_finish": "shutdown" }` da açabilir.
Yalnız DONE/BLOCKED sonunda çalışan Anafor işleri beklenir (en çok 30 dakika),
ardından kapatma 120 saniye sonra zamanlanır. Başka uygulamalardaki kaydedilmemiş
veriler kaybolabilir. Windows'ta iptal: `shutdown /a`; macOS/Linux'ta `shutdown -c`.
Bekleme sürerken `anafor loop stop` veya `anafor loop pause` kapanmayı iptal eder;
kapatma zaten zamanlandıysa aynı komut OS iptal komutunu çalıştırmayı dener.

Limit eşikleri `anafor.config.json` içindeki `limits.brain` ile ayarlanır:
varsayılan `warn_at: 75`, `pause_at: 90`, `pause_at_weekly: 95` (yüzde). Eşik
aşılınca döngü tur sonunda duraklar, checkpoint oluşturur ve `resume_at` zamanını
durum dosyasına yazar. `--auto-resume` kullanıcı tercihidir; verilmezse otomatik
devam etmez. Duraklamış işi `anafor loop resume` ile elle sürdürün. `pause` ve
`stop` isteği mevcut tur bitince geçerli olur.

#### Çökmeden kurtarma ve bekçi

Çalışan döngü `.anafor/loop.json` dosyasındaki heartbeat'i dakikada bir yeniler.
Süreç ölür ve heartbeat üç dakikadan eski olursa `anafor loop recover` aynı Claude
oturumunu sürdürür. SessionStart ve statusline kurtarmayı arkada, en fazla üç
dakikada bir dener. `loop.recover_on_crash` varsayılan olarak `true` değerindedir;
projede veya `.anafor/config.json` içinde `false` yaparak kapatabilirsiniz.

Tüm arka plan tetiklerini kapatmak için `ANAFOR_DISABLE_BACKGROUND=1` ayarlayın.
Claude Code kapalıyken Windows bekçisini açıkça `anafor loop watchdog install`
komutuyla kurabilirsiniz. Görev her beş dakikada bir gizli pencerede `.anafor` altındaki
VBS sarmalayıcısını çalıştırır. `uninstall` görevi ve sarmalayıcıyı kaldırır;
`status` görev durumunu gösterir. Diğer platformlarda komut cron ve launchd örnekleri
yazdırır.

Backlog dosyası proje kökünden okunur; tamamlanan satırlar `- [ ] madde` biçiminde
olmalıdır. Örnek:

```markdown
- [ ] Kullanıcı kayıt akışını incele
- [ ] Testleri ekle ve sonucu doğrula
```

Her turun son yanıtı bir `ANAFOR_LOOP` işareti taşımalıdır:
`ANAFOR_LOOP: DONE`, `ANAFOR_LOOP: CONTINUE` veya `ANAFOR_LOOP: BLOCKED <neden>`.
Durum satırında çalışan döngü `↻ döngü #N`, otomatik devamı bekleyen döngü
`⏸ döngü: <saat>'te devam`, elle devam bekleyen döngü ise
`⏸ döngü durakladı: anafor loop resume` olarak görünür. UserPromptSubmit hook'u
limit uyarı eşiği aşıldığında döngü sırasında işi güvenli noktaya getirme notu,
döngü dışında ise büyük veya uzun işe başlamadan önce kullanıcıyı uyarıp onay
isteme notu ekler. Eşik altındaki limitlerde not eklemez.

Öneri: sonraki adımları önceden bir belge, kasa (checkpoint) veya backlog dosyasında
belirleyin. Döngü limitlere uyar ve bunları atlatmaz; paralel beyin başlatmaz, tek
beyin oturumunu sürdürür ve resmi `claude` ikilisini kullanır. Bu hukuki görüş
değildir; sağlayıcıların güncel koşullarını ayrıca inceleyin.

## 3. Günlük akış

| Adım | Komut veya araç |
|---|---|
| Plan | `/anafor:plan <hedef>`: analiz → görevler + kabul kriterleri → onay |
| Dağıt | `/anafor:run`: `job_dispatch` → uzun işte arka plan `anafor job wait <id>` → `job_result` / `job_diff` |

Uzun işleri beklemek için Claude Code'da Bash `run_in_background` kullanarak `anafor job wait <id>` çalıştırın; bitince harness yöneticiyi uyandırır. MCP `job_wait` aracı en fazla 50 saniyelik kısa kontroller içindir.
| Düzelt | `job_request_changes` (aynı işçi oturumu, görev başına en fazla 5) |
| Kabul | `/anafor:accept <görev> <iş>`: `task_accept` kapıları; worktree işi görev dalına birleşir. Standard/deep görevlerde güncel bağımsız review gerekir; review'da medium+ bulgu veya eksik kabul ölçütü varsa, review sonrası `auto_check`'i geçen düzeltme olmadan kabul edilmez. Low/info bulgular `open_low_findings` alanında bildirilir. İşçi testleri çalıştıramadıysa (ör. sandbox): `evidence_generate` → `task_accept` + `verified_by_evidence_reason` |
| Dalına al | `task_merge`: görev dalı → çalışma ağacındaki dal (temiz ağaç şartı) |
| Temizle | `workspace_cleanup` |
| Durum | `/anafor:status` |

### Güvenilir MCP sunucuları

Codex işlerinde bir MCP sunucusunun araçları yalnız **güvenilir kayda** dayanarak otomatik onaylanır (#110 A1). Kayıt kullanıcı kapsamındadır (`~/.anafor/mcp-trust.json`). İşçi korumaları dosya araçlarıyla bu dosyaya yazmayı ve `ext trust|untrust` komutlarını engeller; Codex işçisinin sandbox'ı bu dizine ulaşamaz. OS sandbox'ı olmayan bir işçinin kabuğu yine de yazabilir (aşağıdaki Sınırlar).

```bash
anafor ext trust probe --source-dir ~/mcp/probe --tools ping,search --roles review,analysis --yes -- node server.js   # komut açıkça
anafor ext trusted        # kayıtlar ve bütünlük durumu
anafor ext untrust probe
```

- **Yalnız kullanıcı:** `ext trust` yalnız etkileşimli terminalde ve `--yes` ile çalışır. Komut her zaman `--` sonrasında açıkça verilir (`.mcp.json` kullanılmaz). Komut yapısal bir izin listesine uymalıdır: ya çalıştırılabilir dosya taranan kaynak dizindedir (derlenmiş sunucu ya da başlatıcı betik), ya da bilinen bir yorumlayıcı (`node`, `python`, `ruby`, `perl`, `php`, `pwsh`, `bash`…) ilk argüman olarak kaynak dizindeki betiği çalıştırır: `-- node server.js --port 1`. Betikten önce bayrak olamaz (`-e`, `-c`, `-M`, `--require`, `--env-file`, `-d auto_prepend_file` gibi her yorumlayıcıya özgü yol tek kuralla kapanır); betikten sonraki argümanlar betiğe aittir. Sarmalayıcılar (`env`, `nice`, `timeout`, `cmd /c`), listede olmayan yorumlayıcılar (ör. `java`) ve paket çalıştırıcılar (`npx`, `uvx`, `pnpm`…) reddedilir; bunlar için kaynak dizine bir başlatıcı betik koyun. Kaynak her seferinde SkillSpector ile yeniden taranır; yalnız temiz (`SAFE`) sonuç güvene dönüşür. Komut, çalıştırılabilir dosya ve özetler çıktıda gösterilir.
- **Bütünlük, her işte:** komut birebir; çalıştırılabilir dosyanın ve dosya argümanlarının SHA-256 özeti; kaynak dizinin tam ağaç özeti (bağımlılıklar `node_modules`, `.venv` ve sürüm dosyaları dahil). Sembolik bağlar ve bağlantı noktaları hedeflerine kadar izlenir ve hedef içerik özetlenir; hedef proje içindeyse kayıt güvenilir sayılmaz. Yalnız düzenli dosyalar okunur; özet 50.000 dosya ve 512 MB ile sınırlıdır ve her Codex işinde yeniden hesaplanır (büyük bağımlılık ağaçları iş başlangıcını uzatır). Biri değişirse kayıt kalıcı olarak geçersiz işaretlenir, onay verilmez (`mcp_trust_rejected` olayı) ve yeniden `ext trust` gerekir. İçerik geri alınsa da kayıt geçersiz kalır. Proje içini gösteren bir bağ ya da eksik dosya ise kaydı yalnız o iş için engeller (`missing`); sorun giderilince kayıt yeniden geçerli olur. Sağlayıcıya doğrulanmış çalıştırılabilir dosyanın tam yolu verilir ve `env` boş sabitlenir.
- **Araç ve rol bazında:** onay tüm sunucuya değil, `--tools` ile listelenen araçlara verilir; Codex'te oturumda yalnız bu araçlar görünür (`enabled_tools`) ve onaylıdır. `--roles` verilirse yalnız o rollerdeki işlerde. Bağlanan araçlar `mcp_trust` olayına yazılır.
- **Proje içindeki sunucular:** kaynağı proje içinde olan sunucu güvenilir sayılamaz (işçiler değiştirebilir). Bu sunucular destek dışı değildir: mevcut denetimle (eklenti kapısı `anafor ext add-mcp`, `.mcp.json` korumaları ve sağlayıcının izinleri) çalışmaya devam eder, yalnız otomatik onay almaz.
- **Sağlayıcı güvenliği korunur:** sandbox, onay politikası ve sağlayıcının zorunlu izinleri değişmez; atlatma bayrağı kullanılmaz. Gerçek Codex 0.174 ile doğrulandı: listelenen araç çalıştı, listede olmayan araç oturumda görünmedi.
- **Sunucu sandbox dışında çalışır:** Codex stdio MCP sunucularını kendi sandbox'ının dışında, kullanıcı yetkileriyle başlatır. Yazma, komut çalıştırma ya da ağ yan etkisi olan bir aracın (ör. `write_file`, `exec`) otomatik onaylanması sandbox'tan kaçış anlamına gelir ve böyle bir araç güven kaydını da değiştirebilir. Yalnız yan etkisiz (okuma) araçları güvenilir kayda ekleyin.
- **Sağlayıcılar:** şimdilik Codex. Güven modülü sağlayıcıdan bağımsızdır; Claude Code (`--mcp-config` ve `mcp__<sunucu>__<araç>` izinleri) ve Antigravity için çeviri ayrıca eklenecek.
- **Sınırlar:** güven kaydı tek başına güvenlik garantisi değildir. OS sandbox'ı olmayan bir işçinin kabuğu (Windows'ta cirak, Antigravity) kullanıcı dizinine yazabilirse kaydı da değiştirebilir; `security.require_os_sandbox` bu riski kapatır. Doğrulama iş başında yapılır; sunucu biraz sonra başlar, arada kaynağa yazabilen sandbox'sız bir yazıcı fark yaratabilir. Kayıt alanları okunurken yeniden doğrulanır; bozuk ya da sahte görünen kayıt yok sayılır. Yalnız komuttaki çalıştırılabilir dosya doğrulanır: kaynak dizindeki bir betiğin shebang satırının (`#!/usr/bin/env node`) ya da bir `.cmd` kabuğunun çağırdığı yorumlayıcı çalışma anında PATH üzerinden bulunur. Yorumlayıcının da doğrulanması için onu komutun ilk öğesi olarak verin (`-- node server.js`). Proje içini gösteren argümanlar (dosya ya da dizin, `--bayrak=değer` dahil) reddedilir: projeyi okuyan bir sunucu (ör. dosya sistemi ya da arama) güvenilir kayda alınamaz ve mevcut denetimli yolla (proje `.mcp.json`, eklenti kapısı ve sağlayıcı onayı) kullanılır.
- **Geri alma:** `workers.codex.mcp_trust: false`.

### Codex onay politikası

Anafor her Codex işine `-c approval_policy="never"` verir (#110 A1). Headless `codex exec` onay soramaz ve varsayılanı zaten budur; açıkça verilmesi, `user_config: inherit` ile kullanıcının `on-request` gibi bir ayarının işlerde sessiz retlere yol açmasını önler. Sandbox sınırını gevşetmez: komutlar yine sandbox içinde çalışır, sandbox'ın engellediği işlem yine reddedilir. `--dangerously-bypass-approvals-and-sandbox` kullanılmaz.

- **Geri alma:** `workers.codex.explicit_approval: false`. O zaman `user_config: inherit` ile kullanıcı ayarındaki onay politikası, `isolate` ile Codex'in kendi varsayılanı geçerli olur.
- **Ortam yoklaması:** Anafor'un Windows'taki araç yoklaması da aynı bayrakla çalışır.
- **Kayıt:** `runtime_config` olayında `approval=never`, `approval=user` (geri alınmış, inherit) ya da `approval=default` (geri alınmış, isolate); `anafor metrics --by config` üçünü ayırır.

### İşe özgü ağ izni

Yönetici, ağ gerektiren bir iş için `job_dispatch` çağrısına `network: true` ekler (#105). Karar her iş için, iş çalışırken `network` olayına yazılır: `enabled` ya da `requested-not-applied`. Devir, düzeltme ve otomatik devam işleri isteği devralır; karar o işin işçisine ve çalışma alanına göre yeniden verilir ve kaydedilir. İş emrindeki ağ kuralı yalnız ağ gerçekten açıksa eklenir.

- **Codex:** ağ varsayılan olarak kapalıdır. Yazılabilir çalışma alanında (`shared`, `worktree`) karar her zaman açıkça verilir (`sandbox_workspace_write.network_access=true` ya da `false`); böylece `user_config: inherit` ile kullanıcının kendi `network_access` ayarı örtük olarak işlemez. Oturum devamında da korunur. Windows'ta elevated sandbox altında doğrulandı: kapalıyken `EACCES`, açıkken `HTTP 200`.
- **cirak ve Antigravity:** Anafor bu işçilerin ağ erişimini denetlemez; ağ durumu kendi sandbox'larına ve izinli araçlarına bağlıdır. Windows'ta cirak'ın OS sandbox'ı yoktur ve izinli araçları (ör. `npm`, `npx`, `node`) ağa erişebilir; Antigravity'nin OS sandbox'ı yoktur. `network: true` isteği bu işçilerde uygulanmaz ve `job_dispatch` uyarı döndürür.
- **Salt okunur çalışma alanı:** istek uygulanmaz; `job_dispatch` uyarı döndürür.
- **İş emri:** ağ açıkken işçiye ek bir kural eklenir: iş emrinin gerektirdiği ağ işlemlerini denemesi, engellenirse `blockers` alanına yazması, depo içeriğini, gizli bilgileri ya da kimlik bilgilerini dış servislere göndermemesi ve iş emri istemedikçe kurulum yapmaması.

Windows sandbox'ında ağ engeli `EACCES` olarak görünür; bu nedenle `anafor metrics` bunu `sandbox` sınıfında sayar.

### İncelemede doğrulama komutları

`review.verify_commands: true` (#110 A1, K4) salt okunur inceleme ve analiz işlerine projenin doğrulama komutlarını verir: `test_command` ve package.json içindeki `test`, `lint`, `typecheck` ve `format:check` betikleri. `build` ve `check` derleme çıktısı yazdığı için verilmez. Varsayılan kapalıdır ve yalnız `.anafor/config.json` içinden açılır; depodaki `anafor.config.json` bu anahtarı açamaz.

- **Yalnız OS sandbox'ı altında:** testler incelenen işçinin yazdığı kodu çalıştırır. Bu yüzden komutlar yalnız OS sandbox'ı etkin işçilere verilir: Codex ve `os_sandbox` etkin cirak. Windows'taki cirak ve Antigravity bu komutları almaz; iş emrinde de listelenmez.
- **cirak:** komutlar birebir izin kuralı olarak eklenir (`Bash(npm test)`, `PowerShell(npm test)`). Kabuk metakarakteri, tırnak ya da joker içeren komut listeye girmez. Yazma araçları yasak kalır. Gerçek Claude Code ile doğrulandı: birebir komut çalışır, `npm test -- --extra` reddedilir.
- **Yazımlar:** test çerçeveleri snapshot, kapsam raporu ya da önbellek yazabilir. Çalışma alanının git durumu ve dosya özetleri iş öncesi ve sonrası karşılaştırılır; değişen dosyalar `verify_writes` olayına ve işin uyarılarına yazılır.
- **Kayıt:** iş başına `verify_commands` olayı; `runtime_config` olayında yalnız uygun işlerde `verify=on`, böylece `anafor metrics --by config` açık ve kapalı işleri ayırır.

Varsayılan, A1 benchmark sonucuna göre belirlenecek.

### İş durumları

`queued → starting → running → validating → needs_review → approved → merged`

Hata durumları: `failed`, `timed_out`, `cancelled`, `invalid_output` (işçi şemaya uymayan çıktı verdi).

Sunucu yeniden başlarsa ölü işler `failed (orphaned)` olur. **Hiçbir iş otomatik olarak yeniden çalıştırılmaz.**

## 4. Yönetici disiplini

- Claude'un Anafor projesindeki kod dosyalarını `Edit`/`Write` ile düzenlemesi ve dosya değiştiren shell komutları **engellenir**. Gerekçe Claude'a iletilir ve `.anafor/audit/interventions.jsonl`'e yazılır.
- Serbest olanlar: okuma, test, build, git/gh yönetim komutları, `*.md`, `docs/`, `lat.md/`.
- **Pürüz istisnası:** `intervene` (gerekçe + yollar + en fazla 30 dk) → düzenle → `intervene_end` (özet). Tümü audit'lenir.
- Proje dışı shell izni yalnızca `cd <dış-dizin> && ...` biçimindedir; `git -C` ve `;` zincirleri için `intervene` kullanın.
- **Görev devralma (takeover):** işçiler tekrar tekrar başarısız olursa (varsayılan: 3 başarısız veya reddedilen iş), görev `blocked` olursa ya da bir iş 60 dakikadan uzun sürerse Claude `task_takeover` ile görevi devralır. Aktif işler iptal edilir; Claude yalnızca o görevin worktree'sinde, süreli izinle çalışır. Bitince `takeover_complete` → `task_accept`. Eşikler: `anafor.config.json` → `"escalation": { "failure_threshold": 3, "stall_minutes": 60, "takeover_minutes": 120 }`.
- İşçi worktree'leri (`.anafor/worktrees/`) hiçbir `allow_paths` kuralıyla açılamaz; yalnızca izinle düzenlenebilir.
- Mod: `anafor.config.json` → `"director_mode": "enforce" | "warn" | "off"`.

## 5. Yapılandırma (`anafor.config.json`)

```json
{
  "director_mode": "enforce",
  "allow_paths": ["lat.md/**", "docs/**", "**/*.md"],
  "default_worker": "codex",
  "routing_mode": "static",
  "worktree_setup": "npm ci",
  "worktree_cache": { "paths": ["node_modules"], "key_files": ["package-lock.json"] },
  "routing": {
    "implementation": ["codex", "cirak"],
    "test": ["cirak", "codex"],
    "analysis": ["cirak", "codex"],
    "review": ["codex", "cirak"]
  },
  "workers": {
    "codex": { "max_concurrency": 2, "windows_sandbox": "elevated" },
    "cirak": { "model": "haiku", "max_concurrency": 3 },
    "fake": { "enabled": false }
  }
}
```

`worktree_cache` yeni worktree'de `worktree_setup` yerine bağımlılık dizinini ana çalışma ağacından **hardlink** ile çoğaltır. Koşullar: `key_files` (ör. `package-lock.json`) iki ağaçta birebir aynı olmalı, dizin gitignore'da olmalı ve kaynakta symlink/junction bulunmamalı. Koşul sağlanmazsa olay günlüğüne nedeni yazılır ve normal `worktree_setup` çalışır. Junction kullanılmaz, çünkü `git worktree remove` junction'ın hedefini (ana projenin `node_modules`'ünü) siler.

`max_parallel_jobs` (varsayılan 4) **makine genelinde** aynı anda çalışabilecek toplam iş sayısıdır: tüm işçiler ve tüm projeler sayılır. Her çalışan runner `~/.anafor/running/` altında süreç kimlikli bir kira bırakır; ölü süreçlerin kiraları sayılmaz. İşçi eşzamanlılık sınırı dolduğunda iş `queued` olarak kaydedilir; slot boşalınca görev önceliği ve FIFO sırasıyla başlar. `job_dispatch` kuyruk sırasını `queue_position` alanında döndürür. `project_status` ve `anafor jobs` kuyruktaki işleri gösterir. Anlık kullanım `project_status.parallel` alanında görünür. İşçi başına sınır ayrıca `workers.<id>.max_concurrency` ile verilir.

`.anafor/config.json` yerel ezmeler içindir (commit edilmez). Proje dosyası önceliklidir.

`auto_continue` varsayılanı `{"enabled": true, "max": 1}` şeklindedir. Kısmi implementation sonucu eksik gereksinim listeliyor ve engel bildirmiyorsa, aynı işçi oturumunda en fazla `max` otomatik düzeltme açılır. Kapatmak için `{"auto_continue":{"enabled":false,"max":1}}` kullanın.

### İşçi CLI yapılandırma yalıtımı

İşçi yalıtımı sandbox'ın yerini tutmaz. Codex ve OpenCode iş emirlerine şu sıkılaştırma kuralları eklenir: `git push`, `curl`/`wget` ve worktree dışına yönelik silme (özellikle `rm -rf`) yasaktır; sandbox/izinleri gevşetmek yasaktır ve onay gerektiren adımda işçi durup bildirir. Kurallar iş emrinde açıkça belirtilir ancak CLI seviyesinde zorlayıcı politika değildir. Gelecek adım: Codex `execpolicy` `.rules` ile CLI düzeyinde zorlama. OpenCode kullanıcı izin ayarlarının üzerine yazılmaz ve izin atlatma bayrağı kullanılmaz.

Codex varsayılan olarak `workers.codex.user_config: "isolate"` kullanır. `--ignore-user-config` ile başlar; kişisel `~/.codex/config.toml` (veya `CODEX_HOME`) içinden yalnızca `model` (özel provider yoksa), `model_reasoning_effort` ve Windows `sandbox` ayarları aktarılır. İş emrindeki model/effort ve `workers.codex.windows_sandbox` bu değerleri ezer. Kişisel MCP, plugin ve proje ayarları aktarılmaz. İzolasyonda web arama, uygulama bağlayıcıları ve görsel üretim kapalıdır. İşçi yalnız projenin kendi skill'lerini (`.agents/skills`) görür: Codex'in yerleşik skill'leri (`skills.bundled.enabled=false`), eklenti skill'leri (`features.plugins=false`) ve kullanıcı skill'leri (`~/.agents/skills`, `$CODEX_HOME/skills`; yola göre `skills.config`) bu oturum için kapatılır. codex-cli 0.174.0 ölçümünde skill sayısı 18'den 1'e, ilk tur girdi token'ı 15,3K'dan 13,7K'ya indi. Kullanıcının `sandbox_workspace_write.network_access` ayarı da taşınmaz; sandbox ağ erişimi varsayılan olarak kapalıdır. Bu ayarları ve ağ erişimini işçiye açmanız gerekiyorsa Codex için `inherit` kullanın. codex-cli 0.167.2 ile yapılan ölçümde yaklaşık %22 daha az ilk tur girdi token'ı (16,8K → 13,1K), `--ignore-user-config` tek başına değil, uygulama bağlayıcıları, görsel üretim ve web arama kapatıldığında görüldü; tek başına config yoksayma ölçümünde fark yoktu.

cirak varsayılan olarak (`user_config: "isolate"`) şunları yapar:
- `--disable-slash-commands` ile slash komutlarını ve skill'leri kapatır; `--strict-mcp-config` ile harici MCP yapılandırmasını yüklemez.
- Oturumluk `--settings` ile kullanıcı ve proje ayarlarında etkin olan Claude Code eklentilerini (ajan tanımları ve hook'larıyla) **yalnız bu işçi oturumu için** kapatır. Ayar dosyalarınıza yazılmaz. Açık kalmasını istediğiniz eklentileri `workers.cirak.plugins` ile listeleyin (ör. `["ad@marketplace"]`; varsayılan boş).
- Claude Code yerleşiklerinden `telemetry`, `plugin-authoring` ve `verbs` kapanır; `privacy` (kimlik sızıntısına karşı koruma) ve `agents-md` (AGENTS.md talimatı) açık kalır.
- Anafor'un kendi eklentisi de işçide yüklenmez. Yerine yalnız **işçi koruması** hook'u (`dist/cli/hook.js worker-guard`) verilir. Bu koruma, eklenti kapısı kurallarını (kurulum komutları, skill ve `.mcp.json` dosyalarına doğrudan yazma, `--accept-risk`) uygular ve işçinin `.anafor/` altındaki yetki ve durum dosyalarını değiştirmesini engeller. Engellenen çağrılar `.anafor/audit/interventions.jsonl` dosyasına `worker_guard_violation` olarak yazılır.

Kullanıcının `settings.json` içindeki doğrudan hook'ları (eklenti dışı) etkin kalır. `workers["cirak"].user_config: "inherit"` bu yalıtımın tamamını kaldırır (slash komutları, eklentiler ve işçi koruması); strict MCP yapılandırması korunur.

Kişisel CLI yapılandırmasını bilinçli olarak devralmak için ilgili işçide `"user_config": "inherit"` ayarlayın; örneğin `"workers": { "codex": { "user_config": "inherit" } }`. Bu ayar Codex için kullanıcı config yalıtımını, cirak için slash komutu, eklenti yalıtımını ve işçi korumasını kaldırır.

`routing_mode` varsayılan olarak `static` kalır ve `routing` listesini aynen kullanır. `adaptive` seçildiğinde, aynı rolde en az üç bitmiş işi olan işçiler kabul oranına göre öne alınır; daha az geçmişi olanlar listede bulundukları konumu korur. `worker_stats` MCP aracı (isteğe bağlı `role` filtresiyle) kabul, hata, değişiklik isteği, süre ve token ortalamalarını gösterir.

### Korunan durum (yetki dosyaları)

Yetki ve ayar dosyaları (`.anafor/policy.json`, `.anafor/config.json`, `anafor.config.json`, `.anafor/grants/*.json`) işçilere karşı korunur. **Birincil sınır işletim sistemi düzeyindeki izolasyondur.** Dosya bütünlüğü denetimi tek başına yeterli sayılmaz.

| Katman | Ne yapar | Kapsam |
| --- | --- | --- |
| OS sandbox | Codex `workspace-write`: işçi yalnız kendi worktree'sine yazar. cirak: `workers.cirak.os_sandbox` Claude Code sandbox'ını açar (`auto` varsayılan; `required` sandbox kurulamazsa oturumu açmaz). Sandbox yalnız Bash/PowerShell komutlarını kapsar; Edit/Write araçlarını işçi koruması sınırlar. | Codex: Windows, macOS, Linux. cirak: macOS, Linux, WSL2; yerel Windows'ta yok. |
| Sandbox zorunluluğu | `security.require_os_sandbox: true`: yazma işleri (implementation, test) yalnız OS sandbox'ı garantili işçilere verilir (Codex; cirak yalnız `os_sandbox: "required"` ile). | Tümü |
| İşçi koruması | Araç çağrılarıyla `.anafor/` dosyalarına yazmayı ve yetki değiştiren `anafor` komutlarını (`grant`, `protect`, `roles set`, `capacity`, `migrate`, `setup`, `init`) engeller. | Tümü |
| Yetki kapısı ve iş öncesi denetim | Dosyalar temel kayıttan (`.anafor/protected-baseline.json`) farklıysa `operation_authorize` karar vermez ve iş başlatılmaz. Kayıtta özeti olmayan grant'ler yok sayılır. Bozuk temel kayıt yeniden güvenilmez. | Tümü |
| İş sonrası denetim | İş süresince yapılan değişiklikleri geri yükler, işi başarısız sayar, `.anafor/audit/security.jsonl` dosyasına `protected_state_tampered` yazar. Anafor'un meşru yazıcıları temel kaydı yalnız kendi yazdıkları yol için günceller. | Tümü |

Temel kayıt **silinirse** ilk kullanım gibi yeniden oluşturulur (yalnız bozuk kayıt reddedilir); bu da aynı sınırın parçasıdır. `security.require_os_sandbox` yalnız yazma rollerini (implementation, test) kapsar; inceleme ve analiz işleri her işçiye verilebilir. Bir görev birleştirmesi `anafor.config.json` dosyasını değiştirirse sonraki işler kabul edilene kadar başlamaz: farkı inceleyin, işçinin yazdığı ayarı körü körüne kabul etmeyin.

**Sınır:** OS sandbox'ı olmayan bir işçi (yerel Windows'ta cirak) kullanıcıyla aynı yetkiyle çalışır ve temel kayıt dosyasını da yeniden yazabilir. Böyle bir işçiye karşı bütünlük katmanları yalnız kazara ya da basit değişiklikleri yakalar; güvenlik sınırı değildir. Yetki dosyalarının korunması gerekiyorsa `security.require_os_sandbox: true` kullanın.

Bu dosyaları kendiniz düzenlediyseniz kendi terminalinizde `anafor protect status` ile farkı görün, `anafor protect accept --yes` ile kabul edin. Kabul etmeden önce farkın sizin değişikliğiniz olduğunu doğrulayın. Ajanlar bu komutu çalıştırmaz; işçi koruması engeller. `anafor doctor` farkı ve projenin sistem geçici dizininde olmasını (Codex sandbox'ı orayı yazılabilir sayar) uyarı olarak gösterir.

Benchmark ve test çalıştırmaları `ANAFOR_AUDIT_CONTEXT=bench|test` ile denetim kayıtlarını `.anafor/audit/<bağlam>/` altına yazar; gerçek denetim kaydı karışmaz.

## 6. Yönetişim (commit, push, merge, deploy)

1. `checkpoint`: git durumunun kaydı. Çalışma ağacını değiştirmez.
2. `operation_authorize`: `.anafor/policy.json` + kanıt dosyaları + checkpoint tazeliği. Kanıtları **`.anafor/evidence/`** altına yazın (proje içi, git'e girmez, hook serbest bırakır).
   - Varsayılan politika: otonom commit açık; push, PR, merge ve deploy allowlist'leri **boş** (ret); üretim kapalı.
   - Korumalı riskler (üretim veri kaybı, geri alınamaz değişiklik, güvenlik/erişim politikası, plan dışı maliyet) **her zaman** açık kullanıcı onayı ve kanıtı ister.
   - **Yönetici birleştirme istisnası** (`admin_merge_exception`, isteğe bağlı; yoksa kapalı): tek depo ve hedef dal için yalnız *zorunlu insan incelemesi* yerine bağımsız ajan incelemesini kabul eder. `admin_override: true` ile istenen birleştirme şunları ister:
     - `repository` ve `base_branch` istisna kapsamında;
     - `reviewer` boş değil; `actor`dan ve görevde kod geliştiren işçilerden (ve onların takma adlarından) farklı;
     - `independent_review_evidence` test ve tarama kanıtından ayrı bir proje içi dosya; incelenen commit'i ve beyan edilen seviyeyi içerir;
     - `reviewed_commit` = `commit_hash`, en az 7 onaltılık karakter (kod değiştiyse inceleme tekrarlanır);
     - `unresolved_max_severity` ≤ politika sınırı (yüksek ve kritik her zaman ret).
     - `review_job_id` (#119 adım 3): bağımsız inceleme bir Anafor inceleme işinden gelir. İş aynı göreve ait, `review` rolünde ve tamamlanmış (`needs_review`, `approved` ya da `merged`) olmalı; inceleme sonucu bulunmalı. İşi yapan işçi geliştiricilerden ve `actor`dan farklı olmalı, `reviewer` verilmişse işin işçisiyle aynı olmalı. Bağımsızlık ada değil sağlayıcıya göre de denetlenir (#137): her işin sağlayıcısı adaptörden ve modelden belirlenir (codex → openai; cirak → anthropic; gemini ve antigravity → google; opencode ve local yalnız modeli bilinen bir sağlayıcıya aitse). Yöneticinin sağlayıcısı politikada `admin_merge_exception.manager_provider` ile verilir (`anthropic`, `openai`, `google`); yoksa ret. İnceleyicinin sağlayıcısı yöneticininkinden ve görevin başlamış her uygulama/test işininkinden (yöneticinin devraldığı `director` işleri yöneticinin sağlayıcısı sayılır) farklı olmalı; herhangi birinin sağlayıcısı bilinmiyorsa ret. İnceleme, bir geliştirici işin oturumunu sürdüremez; görevi devralan yönetici inceleyici olamaz. PR'daki her commit (`taban..HEAD`), görev kabulünde (`task_accept`) Anafor'un attığı ve denetim kaydına yazdığı bir iş commit'i ya da görev dalı birleşmesi olmalı; Anafor dışında atılmış, dal güncellemesi ya da yeniden yazılmış commit varsa ret (kullanıcı onayı istisnası yok; değişiklik bir Anafor işiyle ya da devralmayla yapılmalı). Ret iletileri tetiklenen kuralı gösterir (`[sağlayıcı]`, `[oturum]`, `[devralma]`, `[commit]`). `job_dispatch` inceleme işinde işçi verilmezse önce görevin geliştiricilerinden ve yöneticiden farklı sağlayıcının işçisini seçer. Böyle bir işçinin kapasitesi yoksa güvenli seçenekler: kullanım limiti yenilenince aynı gönderimle yeniden deneme (kullanım limitiyle biten inceleme sınıra sayılmaz), modeli bilinen başka bir sağlayıcının işçisi (ör. opencode), ya da insan incelemesiyle birleştirme. Aynı sağlayıcının başka modeli bağımsız sayılmaz. İş `review_base` ile gönderilmeli (ör. `job_dispatch` `review_base: "origin/main"`): Anafor incelenen ağacı iş başlarken kaydeder (HEAD, `merge-base(review_base, HEAD)` tabanı) ve iş bitince yeniden denetler. Başta ve sonda HEAD aynı ve `commit_hash`'e eşit olmalı, çalışma alanında commit edilmemiş değişiklik (`.anafor/` hariç) olmamalı, taban PR'ın GitHub'daki birleştirme tabanı ya da onun atası olmalı. İnceleme sonrası her commit incelemeyi geçersiz kılar; yeni inceleme gerekir. İnceleme işe ayrılmış bir worktree'de çalışmalı (`workspace: "worktree"`); aynı dizini aynı sırada kullanan başka iş varsa ret. Çözülmemiş en yüksek seviye, tüm görevlerde aynı HEAD üzerindeki inceleme işlerinin sonuçlarından hesaplanır (`info` sayılmaz; `critical_count` sıfırdan büyükse ya da seviye bilinmiyorsa kritik; karşılanmamış kabul ölçütü, yalnız "testler çalıştırılamadı" maddeleri hariç, en az medium). Görevde ya da aynı HEAD'de süren bir inceleme işi varsa, beyan hesaplanandan düşükse ya da sonuç yüksek veya kritikse ret. İnceleme geçmişi zincirli denetim kaydından okunur: inceleme işi başlarken ve bitince `.anafor/audit/operations.jsonl`'e kayıt düşer (HEAD, taban, işçi, gönderim parmak izi, bulgular, yeniden deneme gerekçesi); yalnız başlangıç kaydı olan iş sonuçsuz sayılır. Zincir bozuksa ya da yetkiye esas işin kaydı yoksa veya veritabanıyla uyuşmuyorsa ret. Açık bulgular (politika sınırının üstündeki, en geç high) iptal, zaman aşımı, yeni görev ya da yeni PR ile kaybolmaz: bu PR'la ilişkili (aynı görev, ata commit ya da bulgunun dosyasını bu PR değiştiriyor) her açık bulgu, düzeltmeden sonra yetkiye esas inceleme onu `prior_job_ids` ile yeniden denetleyene kadar birleştirmeyi engeller (bulgular inceleyicinin iş emrine eklenir; yeniden bildirmediği bulgu kapanır ve kapanış yetki kaydına yazılır). Bulgu yalnız aynı görevde ya da HEAD'i birleştirilecek HEAD'in atasıysa kapanır; yalnız dosya örtüşmesiyle ilişkili başka PR bulgusu yeniden denetimle bu birleştirmenin önünü açar ama kendi PR'ında açık kalır. İlişkisiz PR'ların bulguları bu birleştirmeyi engellemez ve onunla kapanmaz. Aynı HEAD'deki yüksek bulgu yeniden denetimle kapatılamaz; düzeltme commit'i gerekir. Sonuçsuz biten inceleme (iptal, zaman aşımı, geçersiz çıktı, hata) başarılı sayılmaz ve kalıcı engel de değildir: her biri aynı işçi ve aynı gönderimle (talimat, model, `review_base`, dosyalar, ağ, süre sınırı), `prior_job_ids` ve `retry_reason` verilerek yeniden çalıştırılır (ör. kullanım limiti yenilenince); başka inceleyici ya da değiştirilmiş gönderimle yapılan yeniden deneme sayılmaz. Bu PR'la ilişkili (her görevde) ikiden fazla inceleme sonuçsuz kalırsa (kullanım limitiyle bitenler hariç) yönetici birleştirme istisnası kullanılamaz (insan incelemesiyle birleştirme açık kalır). Devredilen (failover) inceleme sonuçsuz sayılmaz. Kullanıcı onayı (`explicit_user_approval`) bu kuralların hiçbirini aşmaz.
     - `pr_number` (#119): Anafor PR durumunu `gh` ile kendisi okur. PR açık olmalı, çatal (fork) PR olmamalı; hedef dal ve HEAD commit'i beyanla aynı olmalı. Zorunlu kontroller koda gömülmez, deponun kural kümelerinden (yoksa dal korumasından) okunur ve her biri HEAD üzerinde `success` olmalı. Tanımlı zorunlu kontrol yoksa ya da GitHub okunamazsa ret (kapalı başarısızlık).
     - Zorunlu kontrol bir uygulamaya (ör. GitHub Actions) sabitlenmişse yalnız o uygulamanın çalıştırmaları sayılır. Çalıştırmalar iş akışı çalıştırması (`check_suite`) başına gruplanır; her grupta en son çalıştırma esastır ve tüm gruplar başarılı olmalıdır: PR dalına eklenen aynı adlı ikinci bir iş akışı başarısızlığı gölgeleyemez, aynı iş akışının yeniden çalıştırılması ise önceki başarısızlığın yerine geçer. Bir yetki tek bir birleştirme kaydı için kullanılır. Kuyrukta ya da sürmekte olan bir yeniden çalıştırma beklemede sayılır; okunamayan (100'ü aşan) çalıştırma varsa ret.
     - `commit_hash` tam 40 karakterlik SHA olmalı. Yetki verildiğinde doğrulanan GitHub olguları (PR, HEAD, zorunlu kontroller) zincirli denetim kaydına yazılır. Birleştirme `gh pr merge <n> --admin --match-head-commit <commit_hash>` ile yapılır; `operation_record` aynı görev için yetki verilmiş HEAD dışındaki bir commit'i kabul etmez.

     CI, dal koruması, `allowed_merge_branches` ve temiz checkpoint aynen geçerlidir. İşçi süreçleri (`ANAFOR_WORKER=1`) bu istisnayı kullanamaz ve kaydedemez. Bozuk bir istisna bloğu reddedilir.

     **Sınır:** Anafor `gh pr merge --admin` komutunu kendisi çalıştırmaz. Bu kapı, yöneticinin beyanlarını GitHub verisiyle karşılaştıran ve kanıt dosyalarını denetleyen bir karar ve kayıt noktasıdır; GitHub tarafındaki kurallar ve sağlayıcının izin mekanizması ayrıca geçerlidir.
     ```json
     "admin_merge_exception": {
       "enabled": true,
       "repository": "owner/repo",
       "base_branches": ["main"],
       "bypass": "required_human_review",
       "max_unresolved_severity": "medium",
       "decision_ref": "ADR-xxxx"
     }
     ```
3. İşlemi projenin normal araçlarıyla yap.
4. `operation_record`: başarılı, başarısız ve engellenen her deneme append-only `.anafor/audit/operations.jsonl`'e yazılır. Her kayıt bir önceki satırın SHA-256 özetini `prev_sha256` alanında taşır (#119). `anafor doctor` zinciri doğrular (`AUDIT_CHAIN_OK` / `AUDIT_CHAIN_BROKEN`): aradaki bir kaydın silinmesi, değiştirilmesi ya da araya kayıt eklenmesi görünür olur. Zincir kurcalamayı görünür kılar, engellemez: dosyanın tamamını yeniden yazan biri zinciri baştan kurabilir ve sondaki kayıtların silinmesi zinciri bozmaz. Dış bir çapa yoktur: alanı her kayıttan silen biri günlüğü "zincir öncesi" gösterebilir. Yalnız `operations.jsonl` zincirlidir; müdahale ve yetki günlükleri değildir. **Hash zinciri kurcalamayı tespit edilebilir kılar; tek başına değiştirilemez (immutable) bir denetim kaydı sağlamaz.** Değiştirilemezlik için kaydın yazma yetkisi olmayan ayrı bir yere (ör. salt eklenebilir depolama ya da dış çapa) kopyalanması gerekir. Eşzamanlı yazıcılar için kilit, sahibinin süreç kimliğini ve makinesini taşır: kilit yalnız sahibi çökmüşse hemen, sahibi canlıysa ancak 30 saniye askıda kaldıktan sonra devralınır; yavaş ama canlı bir yazıcının kilidi kırılmaz. Kilit 35 saniyede alınamazsa kayıt yine yazılır ve `chain_lock: "timeout"` ile işaretlenir; kayıt kaybolmaz. `anafor migrate` eski kayıtları zincire bağlayarak ekler. Bu özellikten önceki kayıtlar "zincir öncesi" sayılır.

Yıkıcı otomatik kurtarma (`reset --hard`, force push, toplu silme) yapılmaz. Geri alma `git revert` iledir.

## 7. Proje hafızası (Lat.md, isteğe bağlı)

- **Otomatik bağlam:** projede `lat.md/` varsa her yeni işin emrine görevle ilgili bölümler eklenir ("Proje hafızası"). Seçim `lat search` ile yapılır (çevrimdışı hibrit arama, en fazla 4 bölüm, ~4000 karakter). `lat` kurulu değilse yerleşik anahtar kelime araması kullanılır. Düzeltme ve devam işlerinde eklenmez, çünkü o oturumda bağlam zaten var. Kapatmak için: `"memory_context": false`. Olay günlüğünde `memory` olayı ve `memory_metrics` kaydı oluşur.

- `memory_lock acquire` → `lat.md/` güncelle → `lat check` → `memory_lock release` (token ile). Kira kendiliğinden düşmez.
- `memory_metrics`: kısa maskelenmiş etiket. Token sayıları yalnızca işçi veya CLI gerçek değer raporladığında yazılır.

## 7b. Oturum ve kullanım limitleri

```bash
node /yol/anafor-mcp/dist/cli/main.js limits
# codex        ok       5s %10 (Sal 01:55) · 7g %38 (Cmt 19:49)
# claude       warning  5s %84 · 7g %26
```

MCP aracı: `workers_limits`. Kaynaklar (yalnızca resmi araçların kendi verdiği bilgiler; kimlik bilgisine dokunulmaz):

| İşçi | Kaynak |
|---|---|
| Codex | `codex app-server` içindeki salt okunur `account/rateLimits/read`; erişilemezse rollout yedeği. `anafor limits --refresh` canlı yeniler, statusline önbelleği en fazla 5 dakikada bir arka planda yeniler. |
| Claude (beyin ve cirak) | `cirak` işlerindeki `rate_limit_event` + Claude Code statusline girdisi |
| Antigravity, OpenCode, yerel | Araç limit bildirmiyor → `unknown` |

Beyin oturumunun limitlerini de görmek için Claude Code ayarlarına (`~/.claude/settings.json`) ekleyin:

```json
{ "statusLine": { "type": "command", "command": "node /yol/anafor-mcp/dist/cli/main.js statusline" } }
```

Statusline, Codex limitlerini önbellekten gösterir. Eski gözlemler 30 dakikadan sonra soluk görünür, 24 saatten sonra gizlenir. Varsayılan işçi listesi `codex`'tir; `anafor.config.json` içinde `"statusline": { "workers": [] }` ile kapatılabilir veya başka kayıtlı işçiler eklenebilir.

Router, bir penceresi %100 dolmuş (ve henüz sıfırlanmamış) işçiyi atlar.

## 7c. Kapasite modeli ve rol dağılımı önerisi

`anafor capacity` her hesabı (claude, codex …) limit pencereleriyle gösterir.

**KP (kapasite puanı)** bir pencerenin %1'idir. Boş alan şöyle hesaplanır: `100 − kullanım − rezerv`. Rezerv, senin etkileşimli kullanımın için ayrılan paydır; varsayılan değeri 5 saatlik pencerede %10, haftalık pencerede %15'tir.

**Tempo**, kullanım oranının pencerede geçen süre oranına bölümüdür. Tempo 1'in üstündeyse pencere süresi bitmeden dolar.

**İş başına maliyet nasıl öğrenilir?** Bir iş, aynı hesapta başka iş çalışmazken bittiğinde, runner pencerenin işten önceki ve sonraki kullanımını karşılaştırır. Aradaki fark ilgili hesap, rol ve pencere için `~/.anafor/capacity-costs.json` dosyasına kaydedilir. Planlamada bu ölçümlerin p80 değeri kullanılır. Bu değerden rol başına "~N iş kaldı" tahmini çıkarılır.

Not: Claude hesabını beyin ile `cirak` paylaşır. Bu yüzden Claude için çıkan maliyetler bir üst sınırdır.

**İpuçları:** Bir pencere rezerve ulaştığında, hızlı tükendiğinde ya da bir rolde 2 veya daha az iş kapasitesi kaldığında `anafor capacity` uyarır. Rolün ilk işçisi kısıtlıysa sağlıklı bir yedek önerir ve bunun için kullanılacak `anafor roles set …` komutunu da verir. Aynı bilgi MCP aracı `capacity_status` ile de alınabilir.

**Önerilen rol dağılımı** dönemsel meta profilinden üretilir (2026-Q4, vault'taki F19 araştırması). Örnek:

```bash
anafor capacity recommend claude-max,chatgpt-plus          # öneriyi göster
anafor capacity recommend claude-max,chatgpt-plus --apply  # anafor.config.json → subscriptions + routing
anafor capacity recommend                                  # abonelik kimlikleri listesi
```

Önerinin dayandığı ilkeler:
- Beyin öncü kademede (Opus) çalışır.
- Eşit kademede beynin hesabını paylaşmayan işçi öne alınır.
- İnceleme, uygulayıcıdan farklı bir model ailesine verilir.
- Yerel modeller yalnızca test ve analiz için yedek olarak kullanılır.
- Sağlayıcı koşullarına tabi abonelikli işçiler uyarıyla gösterilir.

Ayarlar (`anafor.config.json`):

```json
{
  "subscriptions": ["claude-max", "chatgpt-plus"],
  "capacity": { "reserve_five_hour": 10, "reserve_weekly": 15, "pace_threshold": 1.2 }
}
```

### Yük dengeleyici

Router, rolün tercih zincirini (`routing`) **abonelik kapasitesine göre** yeniden sıralar. Zincirdeki sıra kalite tercihini gösterir. Dengeleyici bu sırayı yalnızca kısıtlı hesapları geri itmek için değiştirir.

| Strateji | Davranış |
|---|---|
| `balanced` (varsayılan) | Rezerve ulaşmış ya da tahmini iş maliyeti boş alana sığmayan hesaplar sona, hızlı tükenenler ortaya alınır. Henüz gözlenmemiş hesaplar nötr sayılır. |
| `protect-brain` | `balanced` + eşit grupta beynin Claude hesabını kullanan işçiler geriye alınır. |
| `cheap-first` | `balanced` + eşit grupta ucuz kademe (`cost_tier`) önce gelir. |
| `off` | Zincir olduğu gibi kullanılır; yalnızca %100 dolu limitler atlanır. |

Dengeleyici sırayı değiştirdiğinde gerekçesi `job_dispatch` uyarılarında ve işin `route` olayında görünür. Örnek: `yük dengeleyici (balanced): codex yerine cirak — codex: five_hour rezerve ulaştı`.

`failover.enabled` varsayılan olarak açıktır. İşçi belirtilmeden dağıtılan işlerde, önbellekteki 5 saatlik veya haftalık kullanım `failover.threshold_percent` değerine (varsayılan `%95`, eşik dahil) ulaşmışsa işçi atlanır ve uyarıda failover nedeni gösterilir. `enabled: false` eşiği kapatır ama %100 dolu pencereleri yine atlar. Rate-limit hata kaydı ayrı kısa ömürlü cache'te tutulur; adaptörün `resets_at` bilgisi yoksa 15 dakika sonra silinmiş sayılır. Pencerenin `resets_at` zamanı geçince işçi tekrar sıraya katılır. İş çalışma sırasında rate/usage limit hatası verirse Anafor aynı talimatla zincirdeki sonraki uygun işçiye en fazla bir otomatik iş açar; ilk iş `failed_over` olarak kaydedilir. Açıkça seçilmiş işçi için otomatik aktarım yapılmaz.

```json
{ "failover": { "enabled": true, "threshold_percent": 95 } }
```

```json
{ "balancer": { "strategy": "protect-brain" } }
```

## 7d. Token optimizasyonu

Bunlar ek ayar gerektirmeden çalışır:

- **Önbellek dostu iş emri:** Aynı roldeki her işte birebir aynı olan kısım (kurallar, rol, çıktı sözleşmesi, şema) iş emrinin başında yer alır. İşe özgü kısım (kimlik, görev, talimat, hafıza) sondadır. Böylece sağlayıcının prompt önbelleği, tekrar eden önek için girdi maliyetini yaklaşık 0,1× seviyesine düşürür.
- **Düzeltme turunda kısa emir:** İşçi oturumu devam ettirildiğinde (resume) görev ve kurallar yeniden gönderilmez. Yalnızca yeni kimlik, talimat ve bulgular eklenir.
- **Özet sınırı:** İşçinin `summary` alanı en fazla 2000 karakter olabilir; aşarsa kırpılır ve uyarı verilir. Böylece yöneticinin bağlamı küçük kalır.
- **Codex telemetrisi kapalı:** Codex işlerine `analytics.enabled=false` geçirilir.

**Token profili.** Her rol için akıl yürütme düzeyini (effort) belirler. Codex'e `model_reasoning_effort`, cirak'a `--effort` olarak geçirilir.

| Profil | implementation | review | analysis | test |
|---|---|---|---|---|
| `saver` | medium | medium | low | low |
| `balanced` (varsayılan) | medium | high | medium | low |
| `quality` | high | high | high | medium |
| `off` | işçinin kendi varsayılanı | | | |

```json
{
  "token_profile": "saver",
  "workers": { "codex": { "effort": { "review": "high" } } }
}
```

`workers.<id>.effort` ya tek bir değer ya da rol başına bir harita olabilir ve profili ezer.
## 7e. Eklenti kapısı (SkillSpector)

Harici skill ve MCP sunucuları, Anafor projelerinde ancak [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) taramasını geçerse kurulabilir ve çalıştırılabilir.

Tarama her zaman `--no-llm` ile yapılır, yani dosya içeriği hiçbir LLM sağlayıcısına gönderilmez. Tek dış çağrı, bağımlılık adlarının OSV.dev'de sorgulanmasıdır.

| SkillSpector sonucu | Karar |
|---|---|
| Tarama hatası | Engellenir (fail-closed) |
| HIGH / CRITICAL (skor > 50, `DO_NOT_INSTALL`) | Engellenir |
| CAUTION (skor 21–50) | Yalnızca `--accept-risk` ile kurulur; onay kayda geçer |
| SAFE (skor 0–20) | Kurulur |

```bash
anafor ext add ./benim-skill                                  # yerel dizin
anafor ext add https://github.com/kurum/skills --path pdf     # git deposundan bir skill
anafor ext add-mcp arama --source https://github.com/kurum/arama-mcp -- npx -y arama-mcp@1.2.3
anafor ext adopt codex-gpt --user                             # zaten kurulu skill'i yerinde tarat
anafor ext check                                              # kurulu olanların durumu
anafor ext list
```

**Kayıt.** Taramayı geçen eklentiler içerik özetiyle (sha256) kaydedilir:
- proje kapsamı: `.anafor/extensions.json`
- kullanıcı kapsamı: `~/.anafor/extensions.json`

Dosyalar sonradan değişirse eklenti yeniden taranmadan çalışmaz. MCP sunucularında `.mcp.json`'daki komut kayıttakinden farklıysa sunucu yine engellenir.

**Yetenek profilleri (#108, deneysel).** Kayıtlı bir skill, MCP sunucusu ya da pakete maliyet, ölçülen yarar ve görev imzası içeren bir profil eklenebilir: `anafor ext profile <ad> [--user] [--kind skill|mcp|bundle] --file profil.json` (`--clear` siler). Profil yeniden taramada korunur; ölçüm, ölçüldüğü içerik özeti değişince ya da `valid_days` dolunca bayat sayılır. Örnek:

```json
{
  "benefit": "measured",
  "default": "on-demand",
  "gate": "none",
  "signatures": [{ "keywords": ["güvenlik", "security"], "paths": ["src/auth/"], "strength": "strong" }],
  "roles": ["review"],
  "cost": { "context_tokens": 1200, "cost_factor": 1.4 },
  "measured_sha256": "<kayıttaki sha256>",
  "measured_at": "2026-12-01T00:00:00Z",
  "valid_days": 90
}
```

`extensions.capabilities.mode: "advise"` her yeni dağıtımda saf ve deterministik bir çözümleyici çalıştırır (LLM ve ağ yok) ve kararı (`enabled`, `disabled`, `gated`, adla anma önerisi) `capabilities` iş olayına yazar. Davranış değişmez. Varsayılan `off`: çözümleyici hiç çalışmaz. Anahtar sözcükler tam sözcük ve Türkçe büyük/küçük harf kurallarıyla eşleşir. Yol imzaları `.uzantı` (sonek), `dizin/` (önek) ya da yol bileşeni olarak eşleşir. Depodan gelen profiller dağıtımı yavaşlatmasın diye girdiler sınırlıdır: imza başına 64 anahtar sözcük (2–64 karakter), profil başına 32 imza, metnin ilk 20.000 karakteri. Geçersiz profiller atlanır ve olayda `invalid` olarak görünür. `--kind bundle` her zaman kullanıcı kaydını kullanır. Yöneticinin açık isteği bu dilimde kapıyı yalnız raporda geçer; uygulama modunda `approval` kapısı kullanıcı onayı isteyecek. Uygulama modu (`enforce`), #108'deki net yarar kuralı benchmark ile doğrulanınca eklenecek.

**Eklenti paketleri (#109).** Claude Code marketplace eklentileri skill, ajan, hook ve MCP sunucusu taşır. `anafor ext adopt-bundle <ad@marketplace>` kurulu paketi yerinde tarar ve geçerse kullanıcı kaydına `kind: bundle` olarak yazar (içerik özeti, hızlı özet, sürüm, bileşen sayımı). Tarama sırasında içerik değişirse kayıt yapılmaz.

- **İşçi (cirak):** `workers.cirak.plugins` ile açık bırakılan paket yalnız kayıtlı ve değişmemişse açılır; taranmamış ya da değişmiş paket o oturumda kapatılır ve iş olaylarına uyarı yazılır (fail-closed). Codex işçisi yalıtılmış modda eklentileri zaten kapatır.
- **Kullanıcı oturumu:** müdahale edilmez. `anafor ext check` tüm paketlerin durumunu, oturum başı ve `anafor doctor` yalnız işçide açık bırakılan paketleri raporlar.
- **Denetim:** paket kimliğinin tüm kurulumları (kullanıcı ve proje kapsamı) kayıtlı ve değişmemiş olmalı; kurulum yolu Claude Code eklenti dizininde olmalı. Özet `node_modules` ve `.venv` dahil her şeyi kapsar (yalnız `.git` hariç). Her işte hızlı özet (yol, boyut, değişiklik zamanı) karşılaştırılır, tutmazsa tam içerik özeti hesaplanır. Hızlı özet değişiklik zamanını koruyan bir değişikliği görmez; bu yüzden cirak OS sandbox'ı garantili değilken dağıtım tam özet kullanır. `anafor ext check --deep` da tam özet karşılaştırır. SkillSpector `node_modules` ve `.venv` dizinlerinin içeriğini taramaz (bağımlılık listelerini inceler); bu dizinler yalnız özetle sabitlenir ve `adopt-bundle` bunu uyarı olarak bildirir.
- **İşçi koruması:** işçi `anafor ext add|adopt|adopt-bundle|add-mcp|remove` komutlarını çalıştıramaz, `~/.anafor/` ve Claude Code eklenti dizinine yazamaz. OS sandbox'ı olmayan bir işçiye karşı bu korumanın sınırı [korunan durumdaki](#korunan-durum-yetki-dosyaları) sınırla aynıdır.
- **Kapatma:** `extensions.bundles: "off"` paket kapısını kapatır. Claude Code yerleşik (`@builtin`) eklentileri kapsam dışıdır.

**Zorlama** PreToolUse hook'uyla yapılır ve yönetici modundan bağımsızdır. Ayar: `extensions.enforce`; değerleri `block` (varsayılan), `warn` ve `off`.
- Kayıtsız ya da değişmiş bir yerel skill'i (`.claude/skills`, `~/.claude/skills`) çağıran `Skill` aracı engellenir.
- Proje `.mcp.json`'ındaki kayıtsız bir sunucunun araçları engellenir.
- Skill dizinlerine veya `.mcp.json`'a doğrudan yazma engellenir. `claude mcp add`, `claude plugin install`, `codex mcp add`, `npx skills add` gibi komutlar da engellenir ve kullanıcı `anafor ext`'e yönlendirilir.
- `--accept-risk` onayını ajan veremez. Bulgular kullanıcıya gösterilir; kullanıcı onaylarsa komutu kendi terminalinde çalıştırır.
- SessionStart'ta engelli eklentiler listelenir. `anafor doctor`, SkillSpector'ın kurulu olup olmadığını gösterir.

**Kurulum** (Python 3.12 veya 3.13):

```bash
py -3.13 -m venv ~/.anafor/tools/skillspector            # Linux/macOS: python3.13 -m venv …
~/.anafor/tools/skillspector/Scripts/python -m pip install git+https://github.com/NVIDIA/skillspector.git
```

Farklı bir konumdaki kurulumu kullanmak için `extensions.skillspector_bin` ayarlanır.

**Sınırlar:**
- SkillSpector bir sandbox değildir. Temiz sonuç, eklentinin güvenli olduğunu kanıtlamaz; bir savunma katmanıdır.
- Anafor dışında elle kurulan eklentileri yalnızca tespit eder.
- Plugin'lerle gelen skill/MCP'ler ve claude.ai bağlayıcıları bu kapsamın dışındadır.

## 8. Eski software-orchestrator'dan göç

```bash
node /yol/anafor-mcp/dist/cli/main.js migrate /projen
```

`.orchestrator/` **salt okunur** kopyalanır: politika (yeni proje kimliğine bağlanır), görev tarihçesi, audit, checkpoint'ler ve metrikler. İşçi oturumları taşınmaz. Tekrar çalıştırılırsa reddeder.

## 8b. İşçiler ve kullanım koşulları

| İşçi | Nasıl | Durum | Koşul notu |
|---|---|---|---|
| `codex` | `codex exec` (kendi ChatGPT girişin veya API anahtarı) | ✅ doğrulandı | Resmi CLI; ayrıntılar aşağıda |
| `cirak` | `claude -p --model haiku` | ✅ doğrulandı | Resmi `claude` ikilisi; ayrıntılar aşağıda. `ANTHROPIC_API_KEY` işçi ortamından çıkarılır |
| `local` | OpenAI uyumlu API (Ollama, LM Studio) | ✅ sahte sunucuyla test | Yalnızca `analysis`/`review` (dosya düzenlemez) |
| `opencode` | `opencode run --format json` | ✅ doğrulandı (gerçek opencode 1.19.5 + OpenAI uyumlu sağlayıcı) | API anahtarı, yerel model veya ChatGPT planı. **Claude aboneliği OpenCode ile kullanılamaz**; `anthropic/*` modelleri yalnızca `allow_anthropic_api` ile |
| `gemini` | `gemini -p --output-format stream-json --approval-mode auto_edit\|plan` | ✅ doğrulandı (gerçek gemini-cli 0.68 + Gemini API uyumlu sahte sunucu) | Google AI Pro/Ultra girişi 2026-06-18'de kapandı; yalnızca API anahtarı, Vertex veya Code Assist Standard/Enterprise |
| `antigravity` | `agy -p --output-format stream-json --json-schema <dosya> --mode accept-edits\|plan` | ✅ doğrulandı (gerçek agy, uyum testi), **varsayılan kapalı** | Yalnız yerel `.anafor/config.json` ile açılır; yalnız `gemini-*` modelleri. İşletim sistemi sandbox'ı doğrulanmadı (`sandbox: none`): `security.require_os_sandbox` açıkken yazma işi almaz. |

**Kullanım sınırı:** Anafor kişisel ve yerel kullanım içindir: kendi hesabın ve makinen, resmi ve değiştirilmemiş CLI'lar. Kimlik bilgisi/oturum token'ı okunmaz, saklanmaz veya aktarılmaz; limit atlatılmaz. Anafor'u abonelik üzerinden başkalarına barındırılmış hizmet olarak sunma. Yüksek paralellik sağlayıcı kısıtlamasına yol açabilir.

- **Claude:** Anthropic [Legal & Compliance](https://code.claude.com/docs/en/legal-and-compliance) sayfasına göre kendi abonelik girişi resmi `claude` ikilisiyle ordinary, individual usage için izinlidir. Kimlik bilgisi aracılığı ve başkaları adına yönlendirme yasaktır.
- **Codex:** resmi CLI ve kendi ChatGPT girişi. [OpenAI Kullanım Politikaları](https://openai.com/policies/usage-policies/) (2026-11-20): OpenAI çıktıları rakip model eğitimi için veri/puan/sıralama üretmekte kullanılamaz. Anafor işçi istatistikleri ve ölçümleri yalnızca değerlendirme/kıyaslama içindir; eğitim verisi olarak dışa aktarılmamalıdır. Başkalarına model erişimi sağlayan platformlar OpenAI onayı ister.
- **Antigravity (ADR-0010, 2026-12-08):** Google [Ek Koşullar §6](https://antigravity.google/terms) ve [FAQ](https://antigravity.google/docs/faq) 2026-12-01'de güncellendi. Değiştirilmemiş `agy`'yi headless modda (`agy -p`) "calling it as a tool or subagent from another harness" biçiminde çalıştırmak artık açıkça izinli. Yasak olanlar: Antigravity OAuth token'larını resmi çalışma ortamı dışında kullanmak, agy'yi ham model vekili olarak kullanmak, yetkileri kullanıcılar arasında paylaşmak. Anafor agy'yi kendi ajan döngüsüyle bağımsız işçi olarak çalıştırır; agy'nin kimlik bilgisi dosyalarına ve Google'ın iç API'lerine dokunmaz. İlk aşamada yalnız `gemini-*` modelleri kullanılır; Antigravity üzerinden sunulan Claude ve GPT modelleri ek koşullar doğrulanana kadar reddedilir. ACP tabanlı harici orkestrasyon ve sürekli insansız döngüler kapsam dışı. Bu bilgi hukuki görüş değildir.
- Bu bilgi hukuki görüş değildir.
- Bu özet hukuki görüş değildir; güncel sağlayıcı koşullarını kendin kontrol et.

Örnek yapılandırma:

```json
{
  "workers": {
    "local": { "model": "qwen3-coder", "base_url": "http://127.0.0.1:11434/v1" },
    "opencode": { "model": "ollama/qwen3-coder" },
    "antigravity": { "enabled": false }
  },
  "routing": { "review": ["codex", "local", "cirak"] }
}
```


**Antigravity ve terminal komutları:** headless `agy`, izin soramadığı için komutları otomatik reddeder. Anafor izin atlatma bayrağı kullanmaz; bunun yerine o oturuma özel `--settings` ile yalnızca şu komutlara izin verir: projenin `test_command` değeri ve `workers.antigravity.allowed_commands`. `allowed_commands` ve `bin` yalnız commit edilmeyen `.anafor/config.json` içinden okunur; depodaki `anafor.config.json` bunları belirleyemez. agy 1.5.9 joker desteklemez, komutlar **birebir** eşleşmelidir. İzin listesi iş emrine de yazılır. Reddedilen komutlar iş olaylarında `error` olarak görünür.

```json
{ "workers": { "antigravity": { "enabled": true, "allowed_commands": ["npm run lint"] } } }
```
Antigravity'yi açmak için `anafor setup` onayını verin ya da yalnız commit edilmeyen `.anafor/config.json` içine `{ "workers": { "antigravity": { "enabled": true } } }` yazın. Depodaki `anafor.config.json` Antigravity'yi açamaz. `.anafor/config.json` git tarafından izleniyorsa depo içeriği sayılır: Antigravity açma, agy ikilisi, komut izinleri ve `user_config: inherit` ondan alınmaz (`git rm --cached .anafor/config.json`). Eski `accept_terms_risk` ve `acknowledge_terms` anahtarları artık etkisiz. Model belirtilmezse agy kendi varsayılanını seçer ve akış hangi modelin kullanıldığını bildirmez; bu yüzden Anafor `--model`'i her zaman açıkça geçirir. Varsayılan `gemini-4-neon-medium`; `workers.antigravity.model` ile değişir. Model resmi `agy models` listesinde yoksa işçi kullanılamaz olarak işaretlenir.

Gerçek uyum testleri (Antigravity: `agy` ile bir kez giriş yaptıktan sonra `ANAFOR_AGY_BIN=<agy.exe yolu> ANAFOR_E2E_AGY=1`):
- OpenCode, hesap gerektirmeden sahte sağlayıcıyla: `ANAFOR_E2E_OPENCODE_BIN=<opencode yolu> npx vitest run test/integration/opencode-real.test.ts`
- Gemini, hesap gerektirmeden sahte API ile: `ANAFOR_E2E_GEMINI_BIN=<gemini yolu> npx vitest run test/integration/gemini-real.test.ts`
- Gerçek modellerle: `ANAFOR_E2E_OPENCODE_MODEL=ollama/qwen3-coder`, `ANAFOR_E2E_GEMINI=1`, `ANAFOR_E2E_AGY=1` ile `npx vitest run test/integration/conformance.test.ts`

## 9. Yeni bir işçi eklemek

1. `src/adapters/<işçi>.ts`: `WorkerAdapter` (`detect`, `capabilities`, `start`, isteğe bağlı `resume`). Olayları `WorkerEvent`'e çevir; son mesaj `WorkerResult v1` JSON'u olmalı.
2. `src/adapters/registry.ts`'e bir satır ekle.
3. `anafor.config.json` → `routing`.
4. `test/integration/conformance.test.ts`'e bir satır ekle ve gerçek işçiyle çalıştır.

## 10. Sorun giderme

| Belirti | Çözüm |
|---|---|
| `NOT_INITIALIZED` | Proje kökünde `anafor init` |
| `WORKER_UNAVAILABLE` | `anafor doctor`; `codex login`; `workers_list` nedenleri |
| `invalid_output` | `job_events` / `.anafor/jobs/<iş>/stdout.log`; işçi şemaya uymadı, yeniden dağıt |
| `CONFLICT` (shared) | Paylaşılan alanda tek yazan iş; worktree kullan |
| `task_merge` CONFLICT | İzlenen dosyalarda commit edilmemiş değişiklik var; commit veya stash. İzlenmeyen dosyalar engellemez |
| `task_merge` çakışma | Birleştirme geri alındı; çakışan dosyalar için düzeltme işi dağıt veya `intervene` |
| Codex işi `partial`, testler `spawn EPERM` (Windows) | Codex sandbox'ı test çalıştırıcısının alt süreç açmasını engelliyor. `evidence_generate` → diff'i incele → `task_accept` + `verified_by_evidence_reason` |
| Gemini: `Invalid auth method selected` | `~/.gemini/settings.json` içinde `security.auth.selectedType` seçili olmalı (`anafor doctor` gösterir) |
| Hook her şeyi engelliyor | `anafor.config.json` → `director_mode: "warn"` (geçici) |
