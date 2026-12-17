# vuesp-struct

Парсер протокола и бинарный кодек для проектов Vuesp.

Из одного C++ заголовка (`protocol.h`) получаются JSON-описание, TypeScript-константы
и проверка layout для прошивки. Код Arduino и JS всегда синхронизированы.
Для бинарных профилей без `enum key` (например, Zigbee-структур) есть `parseSchema`
и standalone-методы `encodeStruct`/`decodeStruct`.

```bash
npm install vuesp-struct
```

## Быстрый старт

```js
import StructCodec, { parseProtocol } from 'vuesp-struct';

const source = `
enum key : uint8_t { KEY_INIT = 0, KEY_PORT = 1 };
enum cmd : uint8_t { CMD_NONE = 0, CMD_SET = 2 };

struct Init { uint8_t key; };

#pragma pack(push, 1)
struct Port {
  uint8_t key;
  uint8_t gpio;
  uint16_t value;
  uint8_t command;
};
#pragma pack(pop)
`;

const protocol = parseProtocol(source, { file: 'protocol.h' });

const codec = new StructCodec().init(protocol);

const buffer = codec.set('PORT', { gpio: 14, value: 10, command: protocol.enums.CMD.SET });
const message = codec.get(buffer);
// { key: 1, object: { key: 1, gpio: 14, value: 10, command: 2 } }
```

## API

### `parseProtocol(source, options?)`

Разбирает C++ заголовок в JSON:

```json
{
  "protocol": 2,
  "enums": { "KEY": { "INIT": 0 }, "CMD": { "SET": 2, "SAVE": 254 } },
  "structs": {
    "Port": {
      "size": 5,
      "fields": [
        { "name": "key", "kind": "scalar", "type": "uint8_t", "offset": 0 },
        { "name": "value", "kind": "scalar", "type": "uint16_t", "offset": 2 }
      ]
    }
  },
  "descriptions": {}
}
```

Опции: `file` (для ошибок), `maxStructSize` (по умолчанию 8192),
`requireKey` (по умолчанию `true`; при `false` не требует `enum key` и не проверяет
`uint8_t key` у структур-сообщений).

### `parseSchema(source, options?)`

То же самое, что `parseProtocol(source, { ...options, requireKey: false })`:
разбирает `enum`, `struct`, вложенность, массивы, комментарии, `flagGroups`,
`descriptions` и `maxStructSize`, но не требует `enum key` и не вызывает
проверку структур сообщений. Формат результата — тот же `IProtocol`.
`parseProtocol` по умолчанию ведёт себя как раньше и без `enum key` падает.

Поддерживается:

- несколько `enum` с явными значениями и выражениями (`1 << 4`, `A | B`);
- структуры с примитивами, вложенными структурами и массивами `[N]`, `[N][M]`, `char[N]`;
- packed-layout: `size` и `offset` считаются без паддингов;
- комментарии `//` → `descriptions`.

Ошибки приходят как `ProtocolParseError` с адресом `файл:строка:колонка`.

### `new StructCodec().init({ enums, structs, ...options })`

| Метод | Назначение |
|---|---|
| `set(key, payload?)` | собрать `ArrayBuffer`; без payload — только ключ (1 байт), с payload — полная структура, недостающие поля — нули |
| `get(buffer)` | разобрать в `{ key, object }`; `key` — число из `enum KEY` |
| `sizeOf(key)` | размер сообщения |
| `encodeStruct(name, data?, options?)` | собрать `ArrayBuffer` standalone-структуры `name` без байта ключа; отсутствующие поля — значения по умолчанию, как в `set`; `options.exactBytes` — дополнительно проверить точный размер структуры |
| `decodeStruct(name, buffer, options?)` | разобрать standalone-структуру `name` из `ArrayBuffer` или `Uint8Array`; `options.exact` требует `buffer.length === struct.size` (по умолчанию допускается буфер длиннее структуры) |
| `structSize(name)` | размер standalone-структуры |
| `hasStruct(name)` | есть ли структура с точным именем `name` |
| `key`, `cmd`, `enums` | константы из протокола |

`key` можно передавать именем (`'PORT'`) или числом (`9`). Новые standalone-методы
ищут имя структуры точно (без сопоставления через `KEY`), поэтому работают и на
схемах без `enum key`.

Пример standalone-профиля:

```js
import StructCodec, { parseSchema } from 'vuesp-struct';

const schema = parseSchema(`
  struct Attr { uint16_t id; uint8_t value; };
  struct Profile {
    uint8_t attrCount;
    Attr attrs[4];
    uint8_t raw[4];
  };
`);

const codec = new StructCodec().init({
  structs: schema.structs,
  partialArrays: true,
  countFields: { attrs: 'attrCount' },
  bytesAs: 'hex',
  strictRanges: true,
});

const buffer = codec.encodeStruct('Profile', {
  attrs: [{ id: 1, value: 2 }],
  raw: '0a0b',
});

const profile = codec.decodeStruct('Profile', buffer);
// {
//   attrCount: 1,
//   attrs: [{ id: 1, value: 2 }, { id: 0, value: 0 }, { id: 0, value: 0 }, { id: 0, value: 0 }],
//   raw: '0a0b0000',
// }
codec.structSize('Profile'); // 17
codec.hasStruct('Profile'); // true
```

Опции `init` по умолчанию сохраняют прежнее поведение:

| Опция | По умолчанию | Назначение |
|---|---|---|
| `partialArrays` | `false` | разрешить массивы короче `N`; недостающие элементы заполняются значениями по умолчанию; длина больше `N` — ошибка |
| `countFields` | `{}` | сопоставление `поле_массива -> поле_счётчика` в той же структуре (например, `{ attrs: 'attrCount' }`); при `partialArrays: true` и отсутствии явного счётчика в него автоматически пишется `min(providedArray.length, N)`, явное значение не перезаписывается; поддерживаются уточнённые пути вроде `'Container.inner.values': 'InnerList.count'` |
| `strict` | `false` | запрещать неизвестные ключи в объектах при кодировании (рекурсивно, для вложенных структур и массивов структур) |
| `strictRanges` | `false` | проверять диапазоны `uint8_t`/`int8_t`/`uint16_t`/`int16_t`/`uint32_t`/`int32_t`/`uint64_t`/`int64_t` и конечность `float`/`double`; без опции сохраняется обычное поведение `DataView` |
| `bytesAs` | `'array'` | при `'hex'` поля `uint8_t[N]` декодируются в hex-строку в нижнем регистре без `0x`; кодирование дополнительно принимает `Uint8Array` и hex-строку (`[0-9a-fA-F]`, чётная длина, без пробелов и `0x`) |

Особенности кодека:

- little-endian;
- `set(key)` без payload — кадр из одного ключа (запрос); кадр полной длины означает запись, поэтому запрос нельзя паддить нулями;
- числовые строки и `boolean` приводятся к числу — формы отдают `string`; нечисловые значения — ошибка;
- `char[N]` — UTF-8 строка с `\0`; `uint8_t[N]` — массив чисел (или hex-строка/`Uint8Array` при кодировании);
- вложенные структуры и многомерные массивы кодируются рекурсивно;
- при `partialArrays: true` паддинг работает рекурсивно для многомерных массивов и массивов структур;
- счётчик `countFields` должен быть целочисленным скалярным полем той же структуры, иначе `init` бросает `StructCodecError`;
- ошибки содержат путь: `PORT.grid[1]: ожидался массив длиной 3`, `Standalone.list[1].extra: неизвестное поле`.

Ограничения standalone-режима:

- заголовок по-прежнему описывает только фиксированный packed-layout: без паддингов, указателей, объединений и переменных длин;
- `char[N]` всегда строка UTF-8 с завершающим `\0` (максимум `N - 1` байт), `bytesAs` на него не влияет;
- `bytesAs: 'hex'` применяется только к одномерным скалярным `uint8_t[N]`, не к `char[N]`, скалярам и многомерным массивам;
- `encodeStruct`/`decodeStruct` работают с полным объявленным размером структуры; `exactBytes`/`exact` не меняют layout, а только проверяют длину буфера.

## Генерация для проекта

В приложении обычно используется скрипт (`vue/scripts/protocol-and-json.js`), который
из `protocol.h` пишет:

- `src/generated/protocol.ts` — `ENUMS`, `KEY`, `CMD`, `PORT`, `STRUCTS`,
  интерфейсы структур, `IMessageMap`, `TMessage`; рантайм инициализируется из них:
  `struct.init({ enums: ENUMS, structs: STRUCTS })`;
- `src/const/protocol.generated.h` — `static_assert(sizeof(...))` и `offsetof(...)`;
- `public/default.json` — только данные приложения (протокол в него не пишется).

Запуск: `npm run protocol`, проверка в CI: `npm run protocol:check`.

## Лицензия

MIT
