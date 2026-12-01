# Веб-мессенджер

Личные чаты по имени пользователя, сообщения и фотографии, история и Web Push. Веб-версию можно открыть на компьютере и добавить на экран «Домой» iPhone из Safari. Push на iPhone требует iOS 16.4 или новее и запуска установленного веб-приложения.

## Бесплатный хостинг

| Куда | Что выбрать |
| --- | --- |
| Cloudflare Pages | Сохраните этот репозиторий приватным. В Cloudflare Workers & Pages создайте Pages-проект из GitHub, выберите этот репозиторий и ветку `main`. Укажите корневой каталог `web`, команду `npm run build` и выходной каталог `dist`. |
| GitHub Pages | На GitHub Free нужен публичный репозиторий. Можно разместить веб-часть в отдельном публичном репозитории с теми же путями. В Settings → Pages выберите GitHub Actions. Затем в Actions запустите **Deploy Messenger to GitHub Pages**. |

Оба варианта публикуют интерфейс сайта. Вход, сообщения, фото и уведомления обслуживает Supabase. Доступ к переписке проверяется на стороне базы. Для личного тестирования у Supabase и Cloudflare есть бесплатные планы с ограничениями. GitHub Pages и Cloudflare Pages публикуют браузерный JavaScript, поэтому секреты туда добавлять нельзя.

Если интеграцию Cloudflare с GitHub использовать неудобно, можно создать Pages-проект через Direct Upload и загрузить папку `dist` после локальной сборки. Для неё подойдёт Windows или Linux с Node.js 22.

## Подключение Supabase

1. Создайте бесплатный проект Supabase. В **SQL Editor** один раз выполните [supabase/schema.sql](supabase/schema.sql). Скрипт создаёт таблицы, закрытый бакет, политику доступа и публикацию Realtime.
2. В **Authentication → URL Configuration** задайте точный URL сайта с завершающим слешем в качестве **Site URL** и разрешённого **Redirect URL**. Для локальной проверки можно добавить `http://localhost:5173/`.
3. Для входа по email оставьте подтверждение почты включённым и настройте минимальную длину пароля 12 символов. Встроенная рассылка Supabase ограничивает доставку писем адресами команды проекта. Для входа друзей можно настроить свой SMTP или включить GitHub OAuth. Для OAuth создайте GitHub OAuth App с callback `https://<project-ref>.supabase.co/auth/v1/callback` и добавьте его Client ID и Client Secret в **Authentication → Providers → GitHub**. При OAuth SMTP для подтверждения входа не требуется.
4. В переменные сборки Cloudflare Pages или **Settings → Secrets and variables → Actions → Variables** добавьте `VITE_SUPABASE_URL` и `VITE_SUPABASE_PUBLISHABLE_KEY` из проекта Supabase. Для GitHub OAuth также задайте `VITE_GITHUB_LOGIN=true`. В браузер передавайте только publishable key. Сервисный ключ Supabase хранится на стороне сервера.

Для проверки на компьютере скопируйте `.env.example` в `.env.local` и заполните эти переменные. Из папки `web` запустите `npm ci`, затем `npm run dev` или `npm run build`.

## Подключение push

1. Команда `npx --yes web-push@3.6.7 generate-vapid-keys` создаст пару VAPID-ключей. Добавьте публичный ключ в переменную сборки `VITE_VAPID_PUBLIC_KEY`. После изменения переменной пересоберите сайт.
2. В Supabase → Edge Functions → Secrets добавьте `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (например, `mailto:you@example.com`) и `APP_ORIGIN` (например, `https://my-messenger.pages.dev`, без пути и завершающего слеша). Закрытый ключ хранится только в Supabase.
3. Из папки `web` выполните `npx supabase login`, затем `npx supabase functions deploy notify --project-ref <project-ref> --no-verify-jwt`. Флаг отключает проверку JWT на шлюзе, поскольку функция сама проверяет токен в Supabase Auth и принимает запрос о сообщении только от его подтверждённого отправителя.
4. На iPhone откройте сайт в Safari → «Поделиться» → «На экран “Домой”». Откройте приложение с новой иконки, войдите и нажмите «Включить уведомления». Проверьте отправку между двумя аккаунтами. Push содержит только текст «Новое сообщение».

Переписка не имеет сквозного шифрования и доступна администратору базы. Веб-версия использует отдельную базу Supabase и отдельные аккаунты от версии на SwiftUI.
