# upkeep — сетевая версия для Render (Node.js + WebSocket)

Готовый авторитетный сервер **upkeep** без PartyKit: один процесс Node.js раздаёт игру (`public/index.html`) и держит WebSocket-комнаты (`UPK-XXXX`) с честным серверным туманом войны.

## Деплой на Render (бесплатно, ~3 минуты)

1. Создайте новый репозиторий на [GitHub](https://github.com/) (например, `upkeep-online`) и загрузите туда **все файлы из этой папки** (`package.json`, `server.js`, `render.yaml`, `README.md` и папку `public/`).
2. Войдите на [render.com](https://render.com/) через GitHub.
3. Нажмите **New + → Web Service** и выберите свой репозиторий `upkeep-online`.
4. Проверьте настройки:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
5. Нажмите **Create Web Service** и подождите 1–2 минуты.
6. Откройте выданную ссылку `https://upkeep-online.onrender.com`:
   - Вы: **Сетевая игра → Создать новую**, настройте слоты и скопируйте код `UPK-XXXX`.
   - Друг: открывает ту же ссылку → **Сетевая игра → Присоединиться по коду** → вводит код.

*(На бесплатном тарифе Render сервер «засыпает» после 15 минут простоя — при первом заходе нужно подождать ~30 секунд, пока он проснётся.)*

## Локальный запуск для проверки

```bash
npm install
npm start
```

Откройте `http://localhost:3000` в двух вкладках браузера.
"# upkeep-render" 
