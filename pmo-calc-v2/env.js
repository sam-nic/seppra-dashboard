// Версия 2, тестовый режим: выдуманные данные, ключ берётся из ссылки (?k=…).
window.PMO_API = 'https://functions.yandexcloud.net/d4e7pdka15rvcha5ttjr?integration=raw';
window.PMO_DEMO = new URLSearchParams(location.search).get('k') || 'нет';
