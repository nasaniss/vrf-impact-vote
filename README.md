# VRF Impact — голосование за импакт идей

Брейншторм в Zoom: ведущий показывает QR-код, участники с телефонов оценивают каждую идею по двум шкалам — **охват** и **сила** (1–3). Ведущий видит, кто как ответил, средний балл и импакт, и копирует итоговую таблицу в Boardmix.

## Установка (macOS)

```bash
brew install --cask nasaniss/vrf/vrf-impact
```

Или скачайте `VRF-Impact_*_universal.zip` со страницы [Releases](../../releases).

## Как устроено

- `server/` — Cloudflare Worker + Durable Object: страница участника (`/r/<комната>`, Vue 3) и веб-сокеты. Деплой: `cd server && npx wrangler deploy`.
- `host/` — приложение ведущего: Tauri 2 + Vue 3. Комната и её секрет создаются при первом запуске и хранятся локально.
- `.github/workflows/release.yml` — сборка universal `.app` по тегу `v*`, релиз и обновление cask в [homebrew-vrf](https://github.com/nasaniss/homebrew-vrf).
- `mockups.html` — макеты экранов.

## Разработка

```bash
npm --prefix server install && npm --prefix server run dev      # http://localhost:8787
npm --prefix host install && cd host && npx tauri dev
```

Новая версия: `git tag v0.2.0 && git push --tags`.
