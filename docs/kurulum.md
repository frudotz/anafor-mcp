🇬🇧 English: [installation.md](en/installation.md)

# Anafor kurulumu (yeni bilgisayar, ~5 dakika)

## 1. Ön koşullar

| Bileşen | Neden | Kurulum |
|---|---|---|
| **Node.js 24+** | Anafor çalışma zamanı | https://nodejs.org (Windows: `winget install OpenJS.NodeJS`) |
| **git** | worktree izolasyonu | https://git-scm.com |
| **Claude Code** | beyin (yönetici) | https://claude.com/claude-code → `claude auth login` |
| En az bir işçi | işi yapan ajan | aşağıya bakın |

İşçiler (en az biri):

| İşçi | Kurulum |
|---|---|
| Codex (önerilen) | `npm install -g @openai/codex` → `codex login` |
| Claude Haiku (`cirak`) | Ek kurulum yok; Claude Code yeterli |
| Yerel model | Ollama (https://ollama.com) veya LM Studio → `anafor.config.json` |
| OpenCode / Gemini / Antigravity | deneysel. Antigravity, Google'ın 2026-12-01 koşullarına göre headless alt ajan olarak izinli; varsayılan kapalı, yalnız Gemini modelleri. Ayrıntılar [kullanim.md](kullanim.md#8b-işçiler-ve-kullanım-koşulları) |

### İsteğe bağlı: gitleaks (önerilen)

`evidence_generate`, gitleaks PATH'teyse yerleşik tarayıcıya ek olarak onu da çalıştırır. Gitleaks, yerleşik tarayıcının kaçırdığı tırnaksız ve yüksek entropili anahtarları da yakalar. Doğrulanmış sürüm **v8.30.1**; checksum ile kurun:

```bash
gh release download v8.30.1 --repo gitleaks/gitleaks --pattern "gitleaks_8.30.1_<os>_<arch>.*" --pattern "gitleaks_8.30.1_checksums.txt"
sha256sum -c --ignore-missing gitleaks_8.30.1_checksums.txt   # eşleşmeli
```

### Windows: Codex sandbox modu (önemli)

Codex'in Windows'taki varsayılan **unelevated** sandbox'ı isimli pipe oluşturmaya izin vermez. Bu yüzden işçi içinden başlatılan, pipe'lı stdio kullanan her alt süreç `spawn EPERM` ile düşer: `npm test`, vitest/jest, derleyiciler. Sonuçta Codex testleri çalıştıramaz. **elevated** sandbox ayrı `CodexSandbox*` hesaplarıyla çalışır ve bu sorunu yaşamaz.

```json
{ "workers": { "codex": { "windows_sandbox": "elevated" } } }
```

- Ayar yalnızca Anafor'un Codex işlerine uygulanır (`-c windows.sandbox="elevated"`); `~/.codex/config.toml` dosyana dokunulmaz.
- elevated mod bir kez yönetici onayıyla kurulum ister (Codex ilk kullanımda sorar). `anafor doctor` mevcut durumu gösterir.
- Proje `AppData` altındaysa sandbox hesabı oraya erişemez; projeyi örneğin Masaüstü veya `C:\src` altında tut.
- Codex ayrıca her `.git` dizinini salt okunur tutar; işçi commit atmaz, commit'i Anafor yapar.

## 2. Anafor'u kur

```bash
npm install -g --ignore-scripts https://github.com/frudotz/anafor-mcp/releases/latest/download/anafor-mcp.tgz
```
Paket üretim bağımlılıklarını içerir; kurulum npm kayıt deposuna ihtiyaç duymaz. Gelecekteki sürümler için `anafor update` kullanın.

Bu, CI'da derlenmiş sürüm paketidir; kurulumda derleme yapılmaz. Belirli bir sürüm: `…/releases/download/v0.2.0/anafor-mcp-0.2.0.tgz` (SHA-256 değerleri sürümdeki `SHA256SUMS.txt`'de). Doğrulamak için: `anafor version`.

> `npm install -g github:frudotz/anafor-mcp` **kullanmayın**: npm git'ten kurulumda bağımlılıkları kurmadığı için derleme başarısız olur.

> Geliştirici kurulumu (kaynak koddan): `git clone https://github.com/frudotz/anafor-mcp && cd anafor-mcp && npm install && npm link`

## 3. Sihirbazı çalıştır

```bash
cd /projen          # en az bir commit'i olan bir git deposu
anafor setup
```

Sihirbazın adımları:

0. **Dil:** Türkçe veya English. Seçim `~/.anafor/setup.json` dosyasına kaydedilir. Etkileşimsiz kurulumda `--lang tr|en` kullanılır; geçici olarak değiştirmek için `ANAFOR_LANG=en` tanımlanabilir.

1. **Ortam:** Node, git ve Claude Code kontrolü.
2. **İşçiler:** hangileri hazır, oturum ve limit durumu, eksikler için kurulum ipucu.
3. **Plugin:** Anafor plugin'ini üretir. Onay verirsen resmi `claude plugin install` komutuyla Claude Code'a **kalıcı** kurar; böylece `--plugin-dir` gerekmez.
4. **Statusline:** `~/.claude/settings.json`'a durum satırı ekler. Mevcut bir statusLine varsa dokunulmaz; değiştirmeden önce yedek alınır. Satır şunları gösterir:

   ```
   anafor v0.9.0 · ⬆ v0.10.0: anafor update · ⚠ 2 iş başarısız: anafor doctor · 5s %24 · 7g %33
   ```

   - **Sürüm:** kurulu Anafor sürümü.
   - **Yeni sürüm:** varsa güncelleme komutuyla birlikte gösterilir. Denetim 6 saatte bir arka planda yapılır ve statusline'ı bekletmez. Yalnızca herkese açık GitHub Release bilgisi okunur. Kapatmak için `ANAFOR_NO_UPDATE_CHECK=1`.
   - **Kararlılık önerileri:**
     - Plugin CLI'dan eskiyse: `anafor setup`.
     - Son `anafor doctor` sorun bulduysa: `anafor doctor`.
     - Projede son 2 saatte 2'den fazla iş başarısız olduysa: `anafor doctor`.
   - **Model ve Claude limitleri.**
5. **Proje:** bulunduğun git deposunu Anafor'a bağlar (`anafor init`). Varsayılan cevap "hayır"dır.

Etkileşimsiz kurulum: `anafor setup --yes`. Atlamak istediğin adımlar için `--no-plugin`, `--no-statusline` veya `--no-project` ekle.

### Claude Code PR atfı

`anafor attribution enable|disable|status` proje düzeyindeki `.claude/settings.json` dosyasındaki PR atfını yönetir; enable/disable dosyayı 2 boşluk girintiyle yeniden yazar. Değişiklikte mevcut `.bak` yoksa tek seferlik yedek oluşturulur. Özel `attribution.pr` metni korunur. `anafor init` ve `anafor setup` onay ister; `--yes` onaylar, etkileşimsiz kullanım yazmaz. Biçim ve varsayılanlar için [Claude Code settings reference](https://code.claude.com/docs/en/settings-reference.md) belgesine bakın. `attribution: false` veya boş `pr` değeri değiştirilmez.
## Güncelleme

```bash
anafor update          # son sürümü indir, SHA-256 doğrula, kur, plugin'i yenile
anafor update --check  # yalnızca yeni sürüm var mı
```

`anafor update` şu adımları izler:
1. Sürümün `SHA256SUMS.txt` dosyasını ve paketini indirir.
2. Özeti doğrular. Uyuşmazsa hiçbir şey kurulmaz.
3. Paketi `npm install -g` ile kurar.
4. Plugin'i `anafor setup --yes --no-statusline --no-project` ile yeniler.

Ardından Claude Code'u yeniden başlat.

## 4. Kullan

```bash
anafor chat                      # beyin ajanla terminalden konuş
# veya
claude                           # Claude Code içinde: /anafor:plan <hedef>
anafor jobs | anafor watch       # işleri izle
anafor limits                    # oturum/kullanım limitleri
anafor roles set review codex,cirak
anafor doctor                    # bölümlere ayrılmış kontrol; sonuç statusline'a yansır
```

## Kullanım koşulları özeti

- Anafor kişisel ve yerel kullanım içindir: kendi hesabın ve makinen, resmi ve değiştirilmemiş CLI ikilileri. Kimlik bilgisi/oturum token'ı okunmaz, saklanmaz veya aktarılmaz; limit atlatılmaz. Yüksek paralellik sağlayıcı kısıtlamasına yol açabilir. Anafor'u aboneliğin üzerinden başkalarına barındırılmış hizmet olarak sunma.
- **Claude:** Anthropic [Legal & Compliance](https://code.claude.com/docs/en/legal-and-compliance) sayfasına göre kendi abonelik girişin resmi `claude` ikilisiyle ordinary, individual usage için izinlidir. Kimlik bilgisi aracılığı ve başkaları adına yönlendirme yasaktır. `ANTHROPIC_API_KEY` işçi ortamından çıkarılır.
- **Codex:** resmi CLI ve kendi ChatGPT girişi kullanılır. [OpenAI Kullanım Politikaları](https://openai.com/policies/usage-policies/) (2026-11-20) uyarınca OpenAI çıktıları rakip model eğitimi için veri, puan veya sıralama üretmekte kullanılamaz. Anafor'un işçi istatistikleri ve ölçümleri yalnızca değerlendirme/kıyaslama içindir; eğitim verisi olarak dışa aktarılmamalıdır. Başkalarına model erişimi sağlayan platformlar OpenAI onayı ister.
- **Gemini CLI:** Google AI Pro/Ultra girişi 2026-06-18'de kapandı; yalnızca API anahtarı, Vertex veya Code Assist Standard/Enterprise kullanılabilir.
- **Antigravity (ADR-0010, 2026-12-08):** Google [Ek Koşullar §6](https://antigravity.google/terms) ve [FAQ](https://antigravity.google/docs/faq) 2026-12-01'de güncellendi. Değiştirilmemiş `agy`'yi headless modda (`agy -p`) "calling it as a tool or subagent from another harness" biçiminde çalıştırmak artık açıkça izinli. Yasak olanlar: Antigravity OAuth token'larını resmi çalışma ortamı dışında kullanmak, agy'yi ham model vekili olarak kullanmak, yetkileri kullanıcılar arasında paylaşmak. Anafor agy'yi kendi ajan döngüsüyle bağımsız işçi olarak çalıştırır; agy'nin kimlik bilgisi dosyalarına ve Google'ın iç API'lerine dokunmaz. İlk aşamada yalnız `gemini-*` modelleri kullanılır; Antigravity üzerinden sunulan Claude ve GPT modelleri ek koşullar doğrulanana kadar reddedilir. ACP tabanlı harici orkestrasyon ve sürekli insansız döngüler kapsam dışı. Bu bilgi hukuki görüş değildir.
- Bu bilgi hukuki görüş değildir.
- Bu özet hukuki görüş değildir; güncel sağlayıcı koşullarını kendin kontrol et.
- Ayrıntı: [kullanim.md](kullanim.md).

## Kaldırma

`anafor setup` onayı Antigravity'yi yalnız commit edilmeyen `.anafor/config.json` içinde etkinleştirir (`workers.antigravity.enabled`). Depo yapılandırması açamaz.

```bash
claude plugin uninstall anafor@anafor-local   # kalıcı kurulduysa
npm uninstall -g anafor-mcp
# isteğe bağlı: ~/.anafor (limitler, kurulum durumu) ve projelerdeki .anafor/ silinebilir
```
