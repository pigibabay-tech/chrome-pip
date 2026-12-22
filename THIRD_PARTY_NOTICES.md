# Third-party notices

Код этого проекта написан заново. При проектировании использованы идеи и проверенные
приёмы из открытых проектов:

## ChromYa

- https://github.com/Mansiper/ChromYa
- MIT License, Copyright (c) 2026 Pavel Razboynikov

Использованы подходы: MAIN-world перехват `MediaSession.prototype.setActionHandler`,
открытие Document Picture-in-Picture из обработчика `enterpictureinpicture`,
подавление `visibilitychange(hidden)` при запуске авто-PiP и пока открыт PiP
(защита от паузы сайтом), кнопка ручного запуска при наведении на видео.

```
MIT License

Copyright (c) 2026 Pavel Razboynikov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
