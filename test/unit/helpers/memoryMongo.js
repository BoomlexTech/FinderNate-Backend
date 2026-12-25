import mongoose from 'mongoose';

/**
 * A few MongoDB collections in memory, for tests that care about HOW something is
 * written: two requests for the same row at once, a save that must fail because
 * the row has moved on, a unique index.
 *
 * It replaces the driver's methods underneath Mongoose, so everything above them
 * is real: the schemas, the casting, the save hooks, the version numbers and the
 * extra conditions of a save. Each operation is atomic, as in MongoDB, and gives
 * other work a turn before it runs, so requests started together really do
 * interleave.
 *
 * It knows the operators the billing code uses and throws on any other, so a new
 * one cannot be silently ignored.
 */

const { BSON } = mongoose.mongo;

// Stored and handed out as copies, the way a database would.
const copy = (doc) => BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: true }));

const isPlain = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

const comparable = (value) => {
    if (value instanceof Date) return value.getTime();
    if (value?._bsontype === 'ObjectId') return value.toString();
    return value ?? null;
};
const same = (a, b) => comparable(a) === comparable(b);

const read = (doc, path) => path.split('.').reduce((value, key) => value?.[key], doc);
const write = (doc, path, value) => {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((value_, key) => (value_[key] ??= {}), doc);
    if (value === undefined) delete target[last];
    else target[last] = value;
};

const matchesValue = (value, wanted) =>
    (Array.isArray(value) ? value.some((item) => same(item, wanted)) : false) || same(value, wanted);

const compare = (value, wanted, test) =>
    value !== undefined && value !== null && test(comparable(value), comparable(wanted));

const OPERATORS = {
    $eq: (value, wanted) => matchesValue(value, wanted),
    $ne: (value, wanted) => !matchesValue(value, wanted),
    $in: (value, list) => list.some((wanted) => matchesValue(value, wanted)),
    $nin: (value, list) => !list.some((wanted) => matchesValue(value, wanted)),
    $gt: (value, wanted) => compare(value, wanted, (a, b) => a > b),
    $gte: (value, wanted) => compare(value, wanted, (a, b) => a >= b),
    $lt: (value, wanted) => compare(value, wanted, (a, b) => a < b),
    $lte: (value, wanted) => compare(value, wanted, (a, b) => a <= b),
    $exists: (value, wanted) => (value !== undefined) === Boolean(wanted),
    $type: (value, type) => {
        if (type === 'string') return typeof value === 'string';
        if (type === 'objectId') return value?._bsontype === 'ObjectId';
        throw new Error(`memoryMongo: $type ${type} is not known`);
    },
};

export const matches = (doc, filter = {}) => Object.entries(filter).every(([key, wanted]) => {
    if (key === '$or') return wanted.some((part) => matches(doc, part));
    if (key === '$and') return wanted.every((part) => matches(doc, part));
    if (key === '$nor') return !wanted.some((part) => matches(doc, part));
    if (key.startsWith('$')) throw new Error(`memoryMongo: ${key} is not known`);
    const value = read(doc, key);
    if (isPlain(wanted) && Object.keys(wanted).some((name) => name.startsWith('$'))) {
        return Object.entries(wanted).every(([operator, operand]) => {
            if (!OPERATORS[operator]) throw new Error(`memoryMongo: ${operator} is not known`);
            return OPERATORS[operator](value, operand);
        });
    }
    return matchesValue(value, wanted);
});

const applyUpdate = (doc, update, { inserting = false } = {}) => {
    for (const [operator, fields] of Object.entries(update)) {
        if (operator === '$setOnInsert' && !inserting) continue;
        for (const [path, value] of Object.entries(fields)) {
            const current = read(doc, path);
            if (operator === '$set' || operator === '$setOnInsert') write(doc, path, value);
            else if (operator === '$unset') write(doc, path, undefined);
            else if (operator === '$inc') write(doc, path, (current || 0) + value);
            else if (operator === '$push') {
                const items = isPlain(value) && value.$each ? value.$each : [value];
                let next = [...(current || []), ...items];
                if (isPlain(value) && value.$slice !== undefined) next = value.$slice < 0 ? next.slice(value.$slice) : next.slice(0, value.$slice);
                write(doc, path, next);
            } else if (operator === '$addToSet') {
                const items = isPlain(value) && value.$each ? value.$each : [value];
                const next = [...(current || [])];
                for (const item of items) if (!next.some((other) => same(other, item))) next.push(item);
                write(doc, path, next);
            } else if (operator === '$pull') {
                write(doc, path, (current || []).filter((item) =>
                    !(isPlain(value) && value.$in ? value.$in.some((v) => same(v, item)) : same(item, value))));
            } else if (operator === '$pullAll') {
                write(doc, path, (current || []).filter((item) => !value.some((v) => same(v, item))));
            } else {
                throw new Error(`memoryMongo: ${operator} is not known`);
            }
        }
    }
};

const project = (doc, projection) => {
    const fields = Object.entries(projection || {});
    if (fields.length === 0) return doc;
    const wanted = fields.filter(([, on]) => on);
    if (wanted.length === 0) {
        for (const [path] of fields) write(doc, path, undefined);
        return doc;
    }
    const out = projection._id === 0 ? {} : { _id: doc._id };
    for (const [path] of wanted) {
        const value = read(doc, path);
        if (value !== undefined) write(out, path, value);
    }
    return out;
};

const order = (docs, sort) => {
    const keys = Object.entries(sort || {});
    if (keys.length === 0) return docs;
    return [...docs].sort((a, b) => {
        for (const [path, direction] of keys) {
            const x = comparable(read(a, path));
            const y = comparable(read(b, path));
            if (x === y) continue;
            return (x > y ? 1 : -1) * (Number(direction) || 1);
        }
        return 0;
    });
};

const uniqueIndexes = (model) => model.schema.indexes()
    .filter(([, options]) => options?.unique)
    .map(([fields, options]) => ({ fields, only: options.partialFilterExpression || null, sparse: Boolean(options.sparse) }));

const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Puts [models] on memory for the duration of a test. Returns an object with one
 * entry per model name: `rows` is the live content, `calls` what was asked of it,
 * `before(name, ...args)` runs ahead of each operation and `failNext(name)` makes
 * one fail.
 *
 * [mock] is node:test's, so `mock.restoreAll()` undoes everything.
 */
export const memoryMongo = (mock, models) => {
    const db = {};
    for (const model of models) {
        const rows = [];
        const calls = [];
        const store = { rows, calls, failNext: null, before: null };
        db[model.modelName] = store;

        const checkUnique = (candidate, { inserting = false } = {}) => {
            // `_id` is unique in every collection.
            const all = inserting ? [{ fields: { _id: 1 } }, ...uniqueIndexes(model)] : uniqueIndexes(model);
            for (const { fields, only, sparse } of all) {
                if (only && !matches(candidate, only)) continue;
                const names = Object.keys(fields);
                if (sparse && names.every((name) => read(candidate, name) === undefined)) continue;
                const taken = rows.find((row) => (inserting || !same(row._id, candidate._id)) &&
                    (!only || matches(row, only)) &&
                    names.every((name) => same(read(row, name), read(candidate, name))));
                if (taken) {
                    const error = new Error(`E11000 duplicate key error collection: test.${model.collection.name}`);
                    Object.assign(error, {
                        name: 'MongoServerError', code: 11000, keyPattern: fields,
                        keyValue: Object.fromEntries(names.map((name) => [name, read(candidate, name)])),
                    });
                    throw error;
                }
            }
        };

        const begin = async (name, ...args) => {
            await turn();
            calls.push({ name, args });
            // Lets a test slip something in at an exact point: what another request did.
            if (store.before) await store.before(name, ...args);
            if (store.failNext && store.failNext(name, ...args)) throw new Error(`memoryMongo: ${model.modelName}.${name} was told to fail`);
        };

        const change = (row, update) => {
            const next = copy(row);
            applyUpdate(next, copy(update));
            checkUnique(next);
            const before = JSON.stringify(BSON.EJSON.serialize(row));
            for (const key of Object.keys(row)) delete row[key];
            Object.assign(row, next);
            return before !== JSON.stringify(BSON.EJSON.serialize(row));
        };

        const insert = (doc) => {
            const row = copy(doc);
            row._id ??= new mongoose.Types.ObjectId();
            checkUnique(row, { inserting: true });
            rows.push(row);
            return row;
        };

        // An upsert starts from the plain equality conditions of the filter.
        const upsert = (filter, update) => {
            const seed = Object.fromEntries(Object.entries(filter).filter(([key, value]) => !key.startsWith('$') && !(isPlain(value))));
            const row = copy(seed);
            applyUpdate(row, copy(update), { inserting: true });
            return insert(row);
        };

        const driver = {
            insertOne: async (doc) => {
                await begin('insertOne', doc);
                return { acknowledged: true, insertedId: insert(doc)._id };
            },
            findOne: async (filter, options = {}) => {
                await begin('findOne', filter, options);
                const [row] = order(rows.filter((item) => matches(item, filter)), options.sort);
                return row ? project(copy(row), options.projection) : null;
            },
            find: (filter, options = {}) => ({
                toArray: async () => {
                    await begin('find', filter, options);
                    let found = order(rows.filter((item) => matches(item, filter)), options.sort);
                    if (options.skip) found = found.slice(options.skip);
                    if (options.limit) found = found.slice(0, options.limit);
                    return found.map((row) => project(copy(row), options.projection));
                },
            }),
            updateOne: async (filter, update, options = {}) => {
                await begin('updateOne', filter, update, options);
                const row = rows.find((item) => matches(item, filter));
                if (!row) {
                    if (!options.upsert) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
                    return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: upsert(filter, update)._id };
                }
                return { acknowledged: true, matchedCount: 1, modifiedCount: change(row, update) ? 1 : 0, upsertedCount: 0, upsertedId: null };
            },
            updateMany: async (filter, update) => {
                await begin('updateMany', filter, update);
                const found = rows.filter((item) => matches(item, filter));
                const modifiedCount = found.filter((row) => change(row, update)).length;
                return { acknowledged: true, matchedCount: found.length, modifiedCount, upsertedCount: 0, upsertedId: null };
            },
            findOneAndUpdate: async (filter, update, options = {}) => {
                await begin('findOneAndUpdate', filter, update, options);
                const [row] = order(rows.filter((item) => matches(item, filter)), options.sort);
                if (!row) return options.upsert ? copy(upsert(filter, update)) : null;
                const before = copy(row);
                change(row, update);
                return project(options.returnDocument === 'after' ? copy(row) : before, options.projection);
            },
            countDocuments: async (filter) => {
                await begin('countDocuments', filter);
                return rows.filter((item) => matches(item, filter)).length;
            },
        };
        for (const [name, method] of Object.entries(driver)) mock.method(model.collection, name, method);

        /** Adds a row as the application would have written it, defaults and all. */
        store.add = (fields) => insert(new model(fields).toObject({ depopulate: true }));
        store.one = (filter = {}) => rows.find((row) => matches(row, filter)) || null;
    }
    return db;
};
