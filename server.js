'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');

const root = __dirname;
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'game.sqlite'));
const generationPlans = new Map();

const defaultProducts = [
    ['p1', 'Молоко 3.2%', 'Молочные продукты', 55, 82, 8, 26],
    ['p2', 'Хлеб деревенский', 'Выпечка', 32, 55, 10, 34],
    ['p3', 'Яблоки', 'Фрукты', 48, 79, 8, 22],
    ['p4', 'Кофе в зёрнах', 'Бакалея', 190, 289, 4, 10],
    ['p5', 'Шоколад', 'Сладости', 65, 105, 6, 18],
    ['p6', 'Вода 1.5 л', 'Напитки', 24, 45, 12, 40],
    ['p7', 'Сыр сливочный', 'Молочные продукты', 120, 185, 5, 13],
    ['p8', 'Печенье овсяное', 'Сладости', 42, 69, 6, 19]
];

db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS stores(
    id TEXT PRIMARY KEY, name TEXT, location TEXT, created_at TEXT,
    is_active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS products(
    id TEXT PRIMARY KEY, name TEXT, category TEXT, cost INTEGER,
    price INTEGER, min_stock INTEGER, active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS stock(
    store_id TEXT, product_id TEXT, quantity INTEGER,
    PRIMARY KEY(store_id, product_id)
  );
  CREATE TABLE IF NOT EXISTS store_products(
    store_id TEXT NOT NULL, product_id TEXT NOT NULL,
    cost INTEGER NOT NULL, price INTEGER NOT NULL,
    min_stock INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(store_id, product_id),
    FOREIGN KEY(store_id) REFERENCES stores(id),
    FOREIGN KEY(product_id) REFERENCES products(id)
  );
  CREATE TABLE IF NOT EXISTS operations(
    id TEXT PRIMARY KEY, type TEXT, store_id TEXT, at TEXT,
    amount INTEGER, items TEXT, details TEXT, batch_id TEXT, batch_day INTEGER
  );
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`);

db.transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
};

// Безопасные миграции для уже существующих баз SQLite.
const operationColumns = db.prepare('PRAGMA table_info(operations)').all().map(row => row.name);
if (!operationColumns.includes('batch_id')) {
    db.exec('ALTER TABLE operations ADD COLUMN batch_id TEXT');
}
if (!operationColumns.includes('batch_day')) {
    db.exec('ALTER TABLE operations ADD COLUMN batch_day INTEGER');
}

const storeColumns = db.prepare('PRAGMA table_info(stores)').all().map(row => row.name);
if (!storeColumns.includes('is_active')) {
    db.exec('ALTER TABLE stores ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
}
db.exec(`
  INSERT OR IGNORE INTO store_products(store_id,product_id,cost,price,min_stock,active)
  SELECT st.id,p.id,p.cost,p.price,p.min_stock,p.active FROM stores st CROSS JOIN products p;
`);

const get = (key, fallback) => {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
};

const set = (key, value) => db.prepare(
    'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
).run(key, JSON.stringify(value));

db.prepare("UPDATE stores SET name='CashFactories' WHERE id='s1' AND name='Уголёк'").run();
db.prepare("UPDATE stores SET name=replace(name,'Уголёк','CashFactories') WHERE name LIKE 'Уголёк №%'").run();

if (!db.prepare('SELECT 1 FROM stores LIMIT 1').get()) {
    db.prepare('INSERT INTO stores(id,name,location,created_at) VALUES(?,?,?,?)').run(
        's1', 'CashFactories', 'Центральный район', new Date().toISOString()
    );

    for (const [id, name, category, cost, price, minStock, quantity] of defaultProducts) {
        db.prepare('INSERT INTO products VALUES(?,?,?,?,?,?,1)')
            .run(id, name, category, cost, price, minStock);
        db.prepare('INSERT INTO stock VALUES(?,?,?)').run('s1', id, quantity);
        db.prepare('INSERT OR IGNORE INTO store_products VALUES(?,?,?,?,?,1)')
            .run('s1', id, cost, price, minStock);
    }

    for (const [key, value] of Object.entries({
        stage: 'kiosk',
        owner: 0,
        auto: { enabled: false, rules: [] },
        adapt: { weights: {}, runs: [] },
        day: 1
    })) set(key, value);
}

// Новые магазины и товары всегда получают собственные настройки ассортимента.
db.exec(`
  INSERT OR IGNORE INTO store_products(store_id,product_id,cost,price,min_stock,active)
  SELECT st.id,p.id,p.cost,p.price,p.min_stock,p.active FROM stores st CROSS JOIN products p;
`);

function autoConfig(storeId) {
    return get('auto:' + storeId, get('auto', { enabled: false, rules: [] }));
}

for (const store of db.prepare('SELECT id FROM stores').all()) {
    const key = 'auto:' + store.id;
    if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) {
        set(key, get('auto', { enabled: false, rules: [] }));
    }
}

function storeProduct(storeId, productId) {
    return db.prepare(`
      SELECT p.id,p.name,p.category,sp.cost,sp.price,sp.min_stock,sp.active
      FROM products p JOIN store_products sp ON sp.product_id=p.id
      WHERE sp.store_id=? AND p.id=?
    `).get(storeId, productId);
}

function state() {
    const stores = db.prepare('SELECT * FROM stores').all();
    const products = db.prepare('SELECT * FROM products ORDER BY category,name').all();
    const stock = db.prepare('SELECT * FROM stock').all();
    const operations = db.prepare('SELECT rowid AS sequence,* FROM operations ORDER BY rowid DESC')
        .all()
        .map(row => ({ ...row, items: JSON.parse(row.items) }));

    const sales = operations.filter(row => row.type === 'sale');
    const revenue = sales.reduce((sum, row) => sum + row.amount, 0);
    const spend = operations
        .filter(row => ['supply', 'auto', 'storePurchase'].includes(row.type))
        .reduce((sum, row) => sum + row.amount, 0);
    const owner = operations
        .filter(row => row.type === 'withdraw')
        .reduce((sum, row) => sum + row.amount, 0);

    return {
        stores,
        products,
        storeProducts: db.prepare('SELECT * FROM store_products').all(),
        stock,
        operations,
        stage: get('stage', 'kiosk'),
        owner,
        balance: 100000 + revenue - spend - owner,
        revenue,
        spend,
        profit: revenue - spend,
        auto: autoConfig('s1'),
        autoByStore: Object.fromEntries(stores.map(store => [store.id, autoConfig(store.id)])),
        adapt: get('adapt:' + 's1', get('adapt', { weights: {}, runs: [] })),
        adaptByStore: Object.fromEntries(stores.map(store => [store.id, get('adapt:' + store.id, get('adapt', { weights: {}, runs: [] }))])),
        lastSimulation: get('lastSimulation', null),
        lastSimulationByStore: Object.fromEntries(stores.map(store => [store.id, get('lastSimulation:' + store.id, null)])),
        day: get('day', 1),
        metrics: {
            salesCount: sales.length,
            units: sales.reduce(
                (sum, row) => sum + row.items.reduce((subtotal, item) => subtotal + item.qty, 0),
                0
            )
        }
    };
}

function qty(storeId, productId) {
    return db.prepare('SELECT quantity FROM stock WHERE store_id=? AND product_id=?')
        .get(storeId, productId)?.quantity || 0;
}

function stockMap(storeId) {
    return Object.fromEntries(
        db.prepare('SELECT product_id,quantity FROM stock WHERE store_id=? ORDER BY product_id')
            .all(storeId)
            .map(row => [row.product_id, row.quantity])
    );
}

function assertStore(storeId) {
    if (!db.prepare('SELECT 1 FROM stores WHERE id=?').get(storeId)) {
        throw Error('Магазин не найден. Выберите существующую точку.');
    }
}

function assertStoreActive(storeId) {
    assertStore(storeId);
    const store = db.prepare('SELECT is_active FROM stores WHERE id=?').get(storeId);
    if (!store || store.is_active !== 1) {
        throw Error('Этот магазин неактивен. Включите его на странице «Магазины», чтобы проводить операции.');
    }
}

function op(type, storeId, amount, items, details, at, batchId = null, batchDay = null) {
    db.prepare(`
      INSERT INTO operations(id,type,store_id,at,amount,items,details,batch_id,batch_day)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(
        randomUUID(),
        type,
        storeId,
        at || new Date().toISOString(),
        amount,
        JSON.stringify(items),
        details || '',
        batchId,
        batchDay
    );
}

function planAutoOrders(stocks, balance, products, config) {
    const orders = [];
    const byId = new Map(products.map(product => [product.id, product]));
    const seen = new Set();

    for (const rule of Array.isArray(config?.rules) ? config.rules : []) {
        if (!rule || typeof rule.productId !== 'string' || seen.has(rule.productId)) continue;
        seen.add(rule.productId);

        const product = byId.get(rule.productId);
        if (
            !rule.enabled ||
            !product ||
            !Number.isSafeInteger(rule.threshold) ||
            rule.threshold < 0 ||
            !Number.isSafeInteger(rule.target) ||
            rule.target <= rule.threshold
        ) continue;

        const hasStock = Object.hasOwn(stocks, product.id);
        const current = stocks[product.id];
        const needed = hasStock ? Math.max(0, rule.target - current) : 0;

        if (!hasStock) {
            orders.push({
                productId: product.id,
                name: product.name,
                qty: 0,
                unit: product.cost,
                cost: 0,
                success: false,
                reason: 'Отказ: отсутствует складская запись'
            });
            continue;
        }

        if (!(current <= rule.threshold && needed > 0)) continue;

        const cost = needed * product.cost;
        const success = balance >= cost;

        orders.push({
            productId: product.id,
            name: product.name,
            qty: needed,
            unit: product.cost,
            cost,
            success,
            reason: success ? 'Автозаказ при низком остатке' : 'Отказ: недостаточно денег'
        });

        if (success) {
            stocks[product.id] += needed;
            balance -= cost;
        }
    }

    return { orders, balance };
}

/*
 * Автопополнение:
 * - работает только на этапе магазина/сети;
 * - работает только при включённом общем переключателе;
 * - проверяет каждое активное правило;
 * - при нехватке денег пишет отказ в журнал, не меняя склад и кассу.
 */
function autoOrder(storeId) {
    assertStore(storeId);

    const config = autoConfig(storeId);

    if (get('stage', 'kiosk') === 'kiosk' || config.enabled !== true) return [];
    if (db.prepare('SELECT is_active FROM stores WHERE id=?').get(storeId)?.is_active !== 1) return [];

    const products = db.prepare(`
      SELECT p.id,p.name,p.category,sp.cost,sp.price,sp.min_stock,sp.active
      FROM products p JOIN store_products sp ON sp.product_id=p.id
      WHERE sp.store_id=? AND sp.active=1 ORDER BY p.id
    `).all(storeId);
    const stocks = stockMap(storeId);
    const plan = planAutoOrders(stocks, state().balance, products, config);
    const events = [];

    for (const order of plan.orders) {
        const items = [{
            productId: order.productId,
            name: order.name,
            qty: order.qty,
            unit: order.unit
        }];

        if (!order.success) {
            op('auto', storeId, 0, items, order.reason);
            events.push(
                order.name + ': ' +
                (order.reason.includes('денег') ? 'не хватило денег' : 'нет записи склада')
            );
            continue;
        }

        const result = db.prepare(
            'UPDATE stock SET quantity=quantity+? WHERE store_id=? AND product_id=?'
        ).run(order.qty, storeId, order.productId);

        if (result.changes !== 1) {
            throw Error('Автозаказ отменён: складская запись товара изменилась.');
        }

        op('auto', storeId, order.cost, items, 'Автозаказ при низком остатке');
        events.push(order.name + ': заказано ' + order.qty);
    }

    return events;
}

function generationFingerprint(storeId) {
    const products = db.prepare(
        'SELECT id,name,category,cost,price,min_stock,active FROM products ORDER BY id'
    ).all();

    return JSON.stringify({
        store: storeId,
        balance: state().balance,
        day: get('day', 1),
        products,
        storeProducts: db.prepare('SELECT * FROM store_products WHERE store_id=? ORDER BY product_id').all(storeId),
        stock: stockMap(storeId),
        auto: autoConfig(storeId),
        weights: get('adapt:' + storeId, get('adapt', { weights: {} })).weights || {}
    });
}

function action(body) {
    return db.transaction(() => {
        const storeId = typeof body.storeId === 'string' && body.storeId ? body.storeId : 's1';

        if (['sale', 'supply', 'withdraw', 'previewGenerate', 'confirmGenerate', 'autoConfig', 'purchaseStore', 'upgrade'].includes(body.action)) {
            assertStore(storeId);
        }
        if (['sale', 'supply', 'previewGenerate', 'confirmGenerate'].includes(body.action)) {
            assertStoreActive(storeId);
        }

        if (body.action === 'sale' || body.action === 'supply') {
            if (!Array.isArray(body.items) || !body.items.length) {
                throw Error('Добавьте товары и количество.');
            }

            const quantities = new Map();

            for (const item of body.items) {
                if (
                    !item ||
                    typeof item.productId !== 'string' ||
                    typeof item.qty !== 'number' ||
                    !Number.isSafeInteger(item.qty) ||
                    item.qty <= 0
                ) {
                    throw Error('Количество каждого товара должно быть положительным целым числом.');
                }

                const next = (quantities.get(item.productId) || 0) + item.qty;
                if (!Number.isSafeInteger(next)) throw Error('Слишком большое количество товара.');
                quantities.set(item.productId, next);
            }

            const lines = [];
            let total = 0;

            for (const [productId, quantity] of quantities) {
                const product = storeProduct(storeId, productId);
                if (product && product.active !== 1) throw Error('Товар отключён в текущем магазине.');

                if (!product) throw Error('Проверьте товар: он не найден или отключён.');

                const shelf = db.prepare(
                    'SELECT quantity FROM stock WHERE store_id=? AND product_id=?'
                ).get(storeId, productId);

                if (!shelf) {
                    throw Error('Операция отменена: для товара «' + product.name + '» не найдена складская запись.');
                }

                if (body.action === 'sale' && quantity > shelf.quantity) {
                    throw Error(
                        'Недостаточно товара «' + product.name + '»: на складе ' +
                        shelf.quantity + ', запрошено ' + quantity + '.'
                    );
                }

                const unit = body.action === 'sale' ? product.price : product.cost;
                total += unit * quantity;

                if (!Number.isSafeInteger(total)) throw Error('Сумма операции слишком велика.');

                lines.push({ productId: product.id, name: product.name, qty: quantity, unit });
            }

            if (body.action === 'supply' && total > state().balance) {
                return {
                    message:
                        'Недостаточно денег: нужно ' + total.toLocaleString('ru-RU') +
                        ' ₽, в кассе ' + state().balance.toLocaleString('ru-RU') +
                        ' ₽. Остатки не изменены.',
                    info: true
                };
            }

            for (const item of lines) {
                const result = db.prepare(
                    'UPDATE stock SET quantity=quantity+? WHERE store_id=? AND product_id=?'
                ).run(body.action === 'sale' ? -item.qty : item.qty, storeId, item.productId);

                if (result.changes !== 1) {
                    throw Error('Операция отменена: остаток товара не удалось обновить.');
                }
            }

            op(
                body.action,
                storeId,
                total,
                lines,
                body.action === 'sale' ? 'Продажа покупателю' : 'Поставка от поставщика'
            );

            // После каждой продажи сразу проверяем правила автопополнения.
            const events = body.action === 'sale' ? autoOrder(storeId) : [];
            generationPlans.clear();

            return {
                message:
                    (body.action === 'sale' ? 'Продажа' : 'Поставка') +
                    ' на ' + total.toLocaleString('ru-RU') + ' ₽ проведена.',
                events
            };
        }

        if (body.action === 'withdraw') {
            const amount = Number(body.amount);

            if (!Number.isSafeInteger(amount) || amount < 1) {
                throw Error('Укажите сумму не меньше 1 ₽.');
            }

            if (amount > state().balance) {
                return {
                    message:
                        'В кассе недостаточно денег для изъятия ' +
                        amount.toLocaleString('ru-RU') + ' ₽. Баланс не изменён.',
                    info: true
                };
            }

            op('withdraw', storeId, amount, [], 'Изъятие владельца');
            generationPlans.clear();
            return { message: 'Забрали ' + amount + ' ₽. Сумма учтена отдельно.' };
        }

        if (body.action === 'autoConfig') {
            if (get('stage', 'kiosk') === 'kiosk') {
                throw Error('Автопополнение откроется после перехода от ларька к магазину.');
            }

            if (!Array.isArray(body.rules)) {
                throw Error('Список правил автозаказа задан некорректно.');
            }

            const seen = new Set();
            const rules = [];

            for (const rule of body.rules) {
                if (
                    !rule ||
                    typeof rule.productId !== 'string' ||
                    seen.has(rule.productId)
                ) {
                    throw Error('Для каждого товара допускается только одно правило автозаказа.');
                }

                seen.add(rule.productId);

                const product = storeProduct(storeId, rule.productId);

                if (!product || product.active !== 1) throw Error('Правило ссылается на товар, отключённый в этом магазине.');

                if (
                    typeof rule.threshold !== 'number' ||
                    !Number.isSafeInteger(rule.threshold) ||
                    rule.threshold < 0
                ) {
                    throw Error('Порог должен быть целым числом не меньше нуля.');
                }

                if (
                    typeof rule.target !== 'number' ||
                    !Number.isSafeInteger(rule.target) ||
                    rule.target <= rule.threshold
                ) {
                    throw Error('Целевой остаток должен быть целым числом и превышать порог.');
                }

                if (!Number.isSafeInteger(rule.target * product.cost)) {
                    throw Error('Целевой остаток слишком велик для цены товара.');
                }

                rules.push({
                    productId: rule.productId,
                    threshold: rule.threshold,
                    target: rule.target,
                    enabled: rule.enabled === true
                });
            }

            // Сначала сохраняем настройки, затем немедленно проверяем склад.
            set('auto:' + storeId, { enabled: body.enabled === true, rules });
            generationPlans.clear();

            // Если включённый товар уже на пороге или ниже, заказ выполняется сейчас.
            // Если денег недостаточно, autoOrder запишет отказ в журнал операций.
            const events = autoOrder(storeId);

            return {
                message: 'Автозаказ настроен. Остатки проверены.',
                events
            };
        }

        if (body.action === 'previewGenerate') {
            if (
                typeof body.days !== 'number' ||
                !Number.isSafeInteger(body.days) ||
                body.days < 1 ||
                body.days > 30
            ) {
                throw Error('Укажите от 1 до 30 целых игровых дней.');
            }

            const days = body.days;
            const products = db.prepare(`
              SELECT p.id,p.name,p.category,sp.cost,sp.price,sp.min_stock,sp.active
              FROM products p JOIN store_products sp ON sp.product_id=p.id
              WHERE sp.store_id=? AND sp.active=1 ORDER BY p.id
            `).all(storeId);
            const adapt = get('adapt:' + storeId, get('adapt', { weights: {} }));
            const auto = get('stage', 'kiosk') === 'kiosk'
                ? { enabled: false, rules: [] }
                : autoConfig(storeId);

            const stocks = stockMap(storeId);
            let balance = state().balance;
            const fingerprint = generationFingerprint(storeId);
            const sales = [];
            let missed = 0;
            let revenue = 0;
            let units = 0;
            const autoItems = [];
            const autoFailures = [];

            for (let day = 0; day < days; day++) {
                const buyersToday = 3 + Math.floor(Math.random() * 4);
                for (let j = 0; j < buyersToday; j++) {
                    const list = [];

                    for (let z = 0; z < 1 + Math.floor(Math.random() * 3) && products.length; z++) {
                        const product = products[Math.floor(Math.random() * products.length)];
                        const available = Object.hasOwn(stocks, product.id) ? stocks[product.id] : 0;
                        const weight = adapt.weights?.[product.id] || 1;
                        const quantity = Math.min(
                            available,
                            Math.max(1, Math.round((1 + Math.random() * 3) * weight))
                        );

                        if (quantity > 0 && !list.some(item => item.productId === product.id)) {
                            list.push({
                                productId: product.id,
                                name: product.name,
                                qty: quantity,
                                unit: product.price
                            });
                        }
                    }

                    if (!list.length) {
                        missed++;
                        continue;
                    }

                    const amount = list.reduce((sum, item) => sum + item.qty * item.unit, 0);
                    if (!Number.isSafeInteger(amount)) throw Error('Сумма симуляции слишком велика.');

                    for (const item of list) stocks[item.productId] -= item.qty;

                    sales.push({ items: list, amount, day: day + 1, autoOrders: [] });
                    revenue += amount;
                    units += list.reduce((sum, item) => sum + item.qty, 0);
                    balance += amount;

                    const plan = auto.enabled === true
                        ? planAutoOrders(stocks, balance, products, auto)
                        : { orders: [], balance };

                    balance = plan.balance;
                    sales.at(-1).autoOrders = plan.orders;

                    for (const order of plan.orders) {
                        (order.success ? autoItems : autoFailures).push(order);
                    }
                }
            }

            const totals = {};

            for (const sale of sales) {
                for (const item of sale.items) {
                    if (!totals[item.productId]) {
                        totals[item.productId] = { name: item.name, qty: 0 };
                    }
                    totals[item.productId].qty += item.qty;
                }
            }

            const planId = randomUUID();

            generationPlans.set(planId, {
                batchId: planId,
                storeId,
                days,
                sales,
                saleCount: sales.length,
                missed,
                units,
                revenue,
                fingerprint
            });

            return {
                message: 'Предварительный план рассчитан.',
                preview: {
                    planId,
                    days,
                    saleCount: sales.length,
                    units,
                    revenue,
                    missed,
                    autoItems,
                    autoFailures,
                    products: Object.values(totals).sort((a, b) => b.qty - a.qty)
                }
            };
        }

        if (body.action === 'confirmGenerate') {
            const plan = generationPlans.get(body.planId);

            if (!plan || plan.storeId !== storeId) {
                throw Error('План устарел или уже подтверждён. Рассчитайте его ещё раз.');
            }

            if (plan.fingerprint !== generationFingerprint(storeId)) {
                throw Error('Цены, остатки, баланс или правила изменились после предпросмотра. Рассчитайте план заново.');
            }

            generationPlans.clear();

            for (let day = 0; day < plan.days; day++) {
                set('day', get('day', 1) + 1);
            }

            const events = [];
            // Все операции получают реальное время проведения, а batch_day хранит игровой день.
            // Это не смешивает исторические даты симуляции с уже существовавшей финансовой историей.
            const batchClockStart = Date.now() - Math.max(0, plan.sales.length - 1) * 1000;
            let batchFrom = null;
            let batchTo = null;
            let saleIndex = 0;

            for (const sale of plan.sales) {
                const saleAt = new Date(batchClockStart + saleIndex * 1000).toISOString();
                saleIndex++;
                batchFrom = batchFrom || saleAt;
                batchTo = saleAt;
                const autoAt = new Date(Date.parse(saleAt) + 1).toISOString();
                for (const item of sale.items) {
                    const result = db.prepare(
                        'UPDATE stock SET quantity=quantity-? WHERE store_id=? AND product_id=?'
                    ).run(item.qty, storeId, item.productId);

                    if (result.changes !== 1) {
                        throw Error('План отменён: складская запись товара изменилась.');
                    }
                }

                op(
                    'sale', storeId, sale.amount, sale.items,
                    'Смоделированный покупатель · План покупателей',
                    saleAt, plan.batchId, sale.day
                );

                for (const order of sale.autoOrders) {
                    const items = [{
                        productId: order.productId,
                        name: order.name,
                        qty: order.qty,
                        unit: order.unit
                    }];

                    if (!order.success) {
                        op(
                            'auto',
                            storeId,
                            0,
                            items,
                            order.reason,
                            autoAt,
                            plan.batchId,
                            sale.day
                        );
                        batchTo = autoAt;
                        events.push(
                            order.name + ': ' +
                            (order.reason.includes('денег') ? 'не хватило денег' : 'нет записи склада')
                        );
                        continue;
                    }

                    const result = db.prepare(
                        'UPDATE stock SET quantity=quantity+? WHERE store_id=? AND product_id=?'
                    ).run(order.qty, storeId, order.productId);

                    if (result.changes !== 1) {
                        throw Error('План отменён: автозаказ не смог обновить склад.');
                    }

                    op(
                        'auto',
                        storeId,
                        order.cost,
                        items,
                        'Автозаказ при низком остатке',
                        autoAt,
                        plan.batchId,
                        sale.day
                    );
                    batchTo = autoAt;
                    events.push(order.name + ': заказано ' + order.qty);
                }
            }

            const batchCheck = db.prepare(`
              SELECT
                COALESCE(SUM(CASE WHEN type='sale' THEN 1 ELSE 0 END),0) AS sale_count,
                COALESCE(SUM(CASE WHEN type='sale' THEN amount ELSE 0 END),0) AS revenue,
                COALESCE(SUM(CASE WHEN type='sale' THEN (
                  SELECT COALESCE(SUM(CAST(json_extract(value,'$.qty') AS INTEGER)),0)
                  FROM json_each(operations.items)
                ) ELSE 0 END),0) AS units,
                COUNT(*) AS operation_count
              FROM operations WHERE batch_id=?
            `).get(plan.batchId);

            if (
                batchCheck.sale_count !== plan.saleCount ||
                batchCheck.units !== plan.units ||
                batchCheck.revenue !== plan.revenue
            ) {
                throw Error('Симуляция не прошла контрольную сверку. Все изменения отменены, повторите расчёт.');
            }

            const simulationMeta = {
                batchId: plan.batchId,
                operationCount: batchCheck.operation_count,
                storeId: plan.storeId,
                days: plan.days,
                saleCount: plan.saleCount,
                units: plan.units,
                revenue: plan.revenue,
                from: batchFrom,
                to: batchTo,
                confirmedAt: new Date().toISOString()
            };
            set('lastSimulation', simulationMeta);
            set('lastSimulation:' + plan.storeId, simulationMeta);

            return {
                batchId: plan.batchId,
                reconciliation: {
                    expectedSales: plan.saleCount, actualSales: batchCheck.sale_count,
                    expectedUnits: plan.units, actualUnits: batchCheck.units,
                    expectedRevenue: plan.revenue, actualRevenue: batchCheck.revenue,
                    operationCount: batchCheck.operation_count
                },
                message:
                    'Симуляция завершена: ' + plan.saleCount + ' покупок, ' +
                    plan.units + ' товаров, выручка ' +
                    plan.revenue.toLocaleString('ru-RU') +
                    ' ₽. Сверка пройдена: ' + batchCheck.sale_count + '/' + plan.saleCount +
                    ' покупок, ' + batchCheck.units + '/' + plan.units + ' единиц. Пропущено из-за отсутствия товара: ' + plan.missed + '.',
                events
            };
        }

        if (body.action === 'adapt') {
            const rows = db.prepare("SELECT items FROM operations WHERE type='sale' AND store_id=?").all(storeId);

            if (rows.length < 5) throw Error('Нужно минимум 5 продаж для адаптации.');

            const totals = {};

            for (const row of rows) {
                for (const item of JSON.parse(row.items)) {
                    totals[item.productId] = (totals[item.productId] || 0) + item.qty;
                }
            }

            const max = Math.max(1, ...Object.values(totals));
            const config = get('adapt:' + storeId, { weights: {}, runs: [] });

            config.weights = {};

            for (const product of db.prepare('SELECT id FROM products').all()) {
                config.weights[product.id] = Math.max(
                    0.65,
                    Math.min(1.6, +(0.8 + 0.8 * (totals[product.id] || 0) / max).toFixed(2))
                );
            }

            config.runs.push({
                at: new Date().toISOString(),
                sales: rows.length,
                totals
            });

            set('adapt:' + storeId, config);
            generationPlans.clear();

            return {
                message:
                    'Спрос пересчитан по ' + rows.length +
                    ' продажам. Изменения влияют только на будущую генерацию.'
            };
        }

        if (body.action === 'resetAdapt') {
            set('adapt:' + storeId, { weights: {}, runs: [] });
            generationPlans.clear();
            return { message: 'Адаптация сброшена, история сохранена.' };
        }

        if (body.action === 'resetDemo') {
            generationPlans.clear();
            db.exec('DELETE FROM operations');
            db.prepare('DELETE FROM stock WHERE store_id<>?').run('s1');
            db.prepare('DELETE FROM stores WHERE id<>?').run('s1');
            db.prepare('UPDATE stores SET name=?,location=?,is_active=1 WHERE id=?')
                .run('CashFactories', 'Главный магазин', 's1');
            db.exec('DELETE FROM store_products');

            for (const [id, name, category, cost, price, minStock, quantity] of defaultProducts) {
                db.prepare(`
          INSERT INTO products VALUES(?,?,?,?,?,?,1)
          ON CONFLICT(id) DO UPDATE SET
            name=excluded.name,
            category=excluded.category,
            cost=excluded.cost,
            price=excluded.price,
            min_stock=excluded.min_stock,
            active=1
        `).run(id, name, category, cost, price, minStock);

                db.prepare(`
          INSERT INTO stock VALUES(?,?,?)
          ON CONFLICT(store_id,product_id) DO UPDATE SET quantity=excluded.quantity
        `).run('s1', id, quantity);
                db.prepare('INSERT INTO store_products VALUES(?,?,?,?,?,1)')
                    .run('s1', id, cost, price, minStock);
            }

            db.exec("DELETE FROM stock WHERE product_id NOT IN ('p1','p2','p3','p4','p5','p6','p7','p8')");
            db.exec("DELETE FROM products WHERE id NOT IN ('p1','p2','p3','p4','p5','p6','p7','p8')");

            for (const row of db.prepare("SELECT key FROM settings WHERE key LIKE 'auto:%' OR key LIKE 'adapt:%' OR key LIKE 'lastSimulation:%'").all()) {
                db.prepare('DELETE FROM settings WHERE key=?').run(row.key);
            }
            for (const [key, value] of Object.entries({
                stage: 'kiosk',
                owner: 0,
                auto: { enabled: false, rules: [] },
                adapt: { weights: {}, runs: [] },
                day: 1,
                lastSimulation: null
            })) set(key, value);

            return { message: 'Демо сброшено: восстановлен стандартный каталог из 8 товаров.' };
        }

        if (body.action === 'upgrade') {
            const stage = get('stage', 'kiosk');
            const current = state();

            if (stage === 'kiosk' && !(current.revenue >= 50000 && current.balance >= 90000)) {
                return {
                    message: 'Для перехода в магазин нужны выручка 50 000 ₽ и баланс 90 000 ₽.',
                    info: true
                };
            }

            if (stage === 'shop' && !(current.revenue >= 180000 && current.balance >= 180000)) {
                return {
                    message: 'Для открытия сети нужны выручка 180 000 ₽ и баланс 180 000 ₽.',
                    info: true
                };
            }

            if (stage === 'kiosk') {
                set('stage', 'shop');
                generationPlans.clear();
                return { message: 'Ларёк стал магазином! Открыты автозаказ и расширенный ассортимент.' };
            }

            if (stage === 'shop') {
                const number = db.prepare('SELECT count(*) n FROM stores').get().n + 1;
                const id = 's' + Date.now();

                db.prepare('INSERT INTO stores(id,name,location,created_at,is_active) VALUES(?,?,?,?,1)')
                    .run(id, 'CashFactories №' + number, 'Район ' + number, new Date().toISOString());

                const sourceSettings = db.prepare(
                    'SELECT product_id,cost,price,min_stock,active FROM store_products WHERE store_id=?'
                ).all(storeId);
                for (const product of sourceSettings) {
                    db.prepare('INSERT INTO stock VALUES(?,?,0)').run(id, product.product_id);
                    db.prepare('INSERT INTO store_products VALUES(?,?,?,?,?,?)')
                        .run(id, product.product_id, product.cost, product.price, product.min_stock, product.active);
                }
                set('auto:' + id, { enabled: false, rules: [] });
                set('adapt:' + id, { weights: {}, runs: [] });

                set('stage', 'chain');
                generationPlans.clear();
                return { message: 'Открыта сеть! Добавлена торговая точка с отдельным складом.' };
            }

            return { message: 'Торговая сеть уже открыта.', info: true };
        }

        if (body.action === 'purchaseStore') {
            if (get('stage', 'kiosk') !== 'chain') {
                throw Error('Сначала откройте этап торговой сети.');
            }
            const count = db.prepare('SELECT count(*) n FROM stores').get().n;
            const price = 75000 + Math.max(0, count - 2) * 25000;
            if (state().balance < price) {
                return { message: 'Для покупки нового магазина нужно ' + price.toLocaleString('ru-RU') +
                        ' ₽. Доступно ' + state().balance.toLocaleString('ru-RU') + ' ₽.', info: true };
            }
            const number = count + 1;
            const id = 's' + randomUUID().replace(/-/g, '').slice(0, 12);
            const name = String(body.name || ('CashFactories №' + number)).trim().slice(0, 60);
            const location = String(body.location || ('Район ' + number)).trim().slice(0, 100);
            if (!name || !location) throw Error('Укажите название и район нового магазина.');
            db.prepare('INSERT INTO stores(id,name,location,created_at,is_active) VALUES(?,?,?,?,1)')
                .run(id, name, location, new Date().toISOString());
            const sourceSettings = db.prepare(
                'SELECT product_id,cost,price,min_stock,active FROM store_products WHERE store_id=?'
            ).all(storeId);
            for (const product of sourceSettings) {
                db.prepare('INSERT INTO stock VALUES(?,?,0)').run(id, product.product_id);
                db.prepare('INSERT INTO store_products VALUES(?,?,?,?,?,?)')
                    .run(id, product.product_id, product.cost, product.price, product.min_stock, product.active);
            }
            set('auto:' + id, { enabled: false, rules: [] });
            set('adapt:' + id, { weights: {}, runs: [] });
            op('storePurchase', storeId, price, [], 'Покупка магазина «' + name + '»');
            generationPlans.clear();
            return { message: 'Магазин «' + name + '» куплен за ' + price.toLocaleString('ru-RU') + ' ₽. Создан отдельный склад.' , newStoreId:id };
        }

        if (body.action === 'setStoreActive') {
            const target = db.prepare('SELECT * FROM stores WHERE id=?').get(body.targetStoreId);
            if (!target) throw Error('Магазин не найден.');
            const active = body.active === true;
            const activeCount = db.prepare('SELECT count(*) n FROM stores WHERE is_active=1').get().n;
            if (!active && target.is_active === 1 && activeCount <= 1) {
                throw Error('Нельзя отключить последний активный магазин сети.');
            }
            db.prepare('UPDATE stores SET is_active=? WHERE id=?').run(active ? 1 : 0, target.id);
            generationPlans.clear();
            return { message: active ? 'Магазин активирован.' : 'Магазин приостановлен. Продажи и закупки отключены.' };
        }

        if (body.action === 'addProduct') {
            const id = randomUUID();
            const name = String(body.name || '').trim();
            const cost = Number(body.cost);
            const price = Number(body.price);
            const minStock = Number(body.min_stock);

            if (
                !name ||
                !Number.isSafeInteger(cost) ||
                !Number.isSafeInteger(price) ||
                price <= cost ||
                cost < 0 ||
                !Number.isSafeInteger(minStock) ||
                minStock < 0
            ) {
                throw Error('Цены должны быть целыми, цена продажи — выше закупочной, минимум — целым числом от нуля.');
            }

            db.prepare('INSERT INTO products VALUES(?,?,?,?,?,?,1)')
                .run(id, name, body.category || 'Разное', cost, price, minStock);

            for (const store of db.prepare('SELECT id FROM stores').all()) {
                db.prepare('INSERT INTO stock VALUES(?,?,0)').run(store.id, id);
                db.prepare('INSERT INTO store_products VALUES(?,?,?,?,?,1)')
                    .run(store.id, id, cost, price, minStock);
            }

            generationPlans.clear();
            return { message: 'Товар «' + name + '» добавлен.' };
        }

        if (body.action === 'setStoreProductActive') {
            const product = storeProduct(storeId, body.productId);
            if (!product) throw Error('Товар не найден в ассортименте магазина.');
            const active = body.active === true;
            if (!active && qty(storeId, product.id) > 0) {
                throw Error('Нельзя отключить товар, пока он есть на складе. Сначала реализуйте остаток.');
            }
            db.prepare('UPDATE store_products SET active=? WHERE store_id=? AND product_id=?')
                .run(active ? 1 : 0, storeId, product.id);
            generationPlans.clear();
            return { message: active ? 'Товар включён в ассортимент магазина.' : 'Товар отключён в этом магазине.' };
        }

        if (body.action === 'deleteProduct') {
            const product = db.prepare('SELECT * FROM products WHERE id=?').get(body.id);
            if (!product) throw Error('Товар не найден.');

            const total = db.prepare(
                'SELECT COALESCE(SUM(quantity),0) n FROM stock WHERE product_id=?'
            ).get(product.id).n;

            if (total > 0) {
                throw Error(
                    'Удалить товар можно, когда его остаток во всех магазинах равен нулю. Сейчас на складе ' +
                    total + ' шт.'
                );
            }

            db.prepare('DELETE FROM stock WHERE product_id=?').run(product.id);
            db.prepare('DELETE FROM store_products WHERE product_id=?').run(product.id);
            db.prepare('DELETE FROM products WHERE id=?').run(product.id);

            for (const store of db.prepare('SELECT id FROM stores').all()) {
                const auto = autoConfig(store.id);
                auto.rules = (auto.rules || []).filter(rule => rule.productId !== product.id);
                auto.enabled = auto.rules.some(rule => rule.enabled);
                set('auto:' + store.id, auto);
            }

            for (const store of db.prepare('SELECT id FROM stores').all()) {
                const adapt = get('adapt:' + store.id, { weights: {}, runs: [] });
                delete adapt.weights[product.id];
                set('adapt:' + store.id, adapt);
            }

            generationPlans.clear();
            return {
                message: 'Товар «' + product.name + '» удалён из каталога. История операций сохранена.'
            };
        }

        if (body.action === 'editProduct') {
            const product = db.prepare('SELECT * FROM products WHERE id=?').get(body.id);
            if (!product) throw Error('Товар не найден.');

            const name = String(body.name || '').trim();
            const cost = Number(body.cost);
            const price = Number(body.price);
            const minStock = Number(body.min_stock);

            if (
                !name ||
                !Number.isSafeInteger(cost) ||
                !Number.isSafeInteger(price) ||
                cost < 0 ||
                price <= cost ||
                !Number.isSafeInteger(minStock) ||
                minStock < 0
            ) {
                throw Error('Цены и минимум должны быть целыми числами; проверьте, что цена продажи выше закупочной.');
            }

            db.prepare('UPDATE products SET name=?,category=? WHERE id=?')
                .run(name, String(body.category || product.category), product.id);
            db.prepare('UPDATE store_products SET cost=?,price=?,min_stock=? WHERE store_id=? AND product_id=?')
                .run(cost, price, minStock, storeId, product.id);

            generationPlans.clear();
            return { message: 'Товар «' + name + '» обновлён.' };
        }

        throw Error('Неизвестная команда.');
    });
}

const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml'
};

http.createServer((req, res) => {
    if (req.url === '/api/state') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(state()));
    }

    if (req.method === 'POST' && req.url === '/api/action') {
        let raw = '';

        req.on('data', chunk => {
            raw += chunk;
            if (raw.length > 1_000_000) {
                res.statusCode = 413;
                res.end('Request too large');
                req.destroy();
            }
        });

        req.on('end', () => {
            try {
                const result = action(JSON.parse(raw || '{}'));
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ ok: true, ...result, state: state() }));
            } catch (error) {
                const expectedFunds = /недостаточно (денег|средств)/i.test(error.message);
                res.statusCode = expectedFunds ? 200 : 400;
                res.setHeader('Content-Type', 'application/json');

                res.end(JSON.stringify(
                    expectedFunds
                        ? { ok: true, info: true, message: error.message, state: state() }
                        : { ok: false, error: error.message, state: state() }
                ));
            }
        });

        return;
    }

    const requestPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const relativePath = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
    const publicRoot = path.resolve(root, 'public');
    const filePath = path.resolve(publicRoot, relativePath);

    if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) {
        res.statusCode = 403;
        return res.end('Forbidden');
    }

    fs.readFile(filePath, (error, data) => {
        if (error) {
            res.statusCode = 404;
            return res.end('Not found');
        }

        res.setHeader('Content-Type', mime[path.extname(filePath)] || 'application/octet-stream');
        res.end(data);
    });
}).listen(process.env.PORT || 4173, '127.0.0.1', () => {
    console.log('CashFactories: http://localhost:' + (process.env.PORT || 4173));
});
