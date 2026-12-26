import mongoose from 'mongoose';

/**
 * MongoDB collections kept in memory, for tests of code that reads and writes
 * several of them (sign-up, deleting an account, reports).
 *
 * Only the driver's methods underneath Mongoose are replaced. Everything above
 * them is real: schemas, casting, defaults, hooks, populate. An operator it does
 * not know throws, so a new one can never be ignored without anybody noticing.
 *
 *   const db = fakeMongo(mock, [User, Post]);
 *   db.User.rows          what is stored now
 *   db.User.add({...})    a row as the application would have written it
 *   db.User.raw({...})    a row exactly as given (an old one, without defaults)
 *   db.User.fail = (operation) => true     makes an operation fail
 *
 * [mock] is node:test's, so mock.restoreAll() undoes everything.
 */

const { BSON } = mongoose.mongo;

const copy = (doc) => BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: true }));

const isPlain = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

const comparable = (value) => {
    if (value instanceof Date) return value.getTime();
    if (value?._bsontype === 'ObjectId') return value.toString();
    return value ?? null;
};
const same = (a, b) => {
    const x = comparable(a);
    const y = comparable(b);
    if (x === y) return true;
    return x !== null && y !== null && typeof x === 'object' && typeof y === 'object' && JSON.stringify(x) === JSON.stringify(y);
};

/** Every value at a dotted path, looking into arrays on the way as MongoDB does. */
const valuesAt = (doc, path) => {
    let level = [doc];
    for (const key of path.split('.')) {
        const next = [];
        for (const value of level) {
            if (value === null || value === undefined) continue;
            if (Array.isArray(value)) {
                if (/^\d+$/.test(key)) next.push(value[Number(key)]);
                for (const item of value) if (item !== null && typeof item === 'object') next.push(item[key]);
            } else if (typeof value === 'object') next.push(value[key]);
        }
        level = next;
    }
    return level.filter((value) => value !== undefined);
};

/** Those values, and the items of the ones that are lists. */
const candidates = (values) => values.flatMap((value) => (Array.isArray(value) ? [value, ...value] : [value]));

const equals = (values, wanted) => {
    if (wanted === null || wanted === undefined) return values.length === 0 || candidates(values).some((v) => v === null);
    if (wanted instanceof RegExp) return candidates(values).some((v) => typeof v === 'string' && wanted.test(v));
    return candidates(values).some((v) => same(v, wanted));
};

const compare = (values, wanted, test) => candidates(values).some((value) =>
    value !== null && typeof comparable(value) === typeof comparable(wanted) && test(comparable(value), comparable(wanted)));

const isOneOf = (values, list) => {
    if (list.length > 20 && list.every((item) => typeof item === 'string')) {
        const set = new Set(list);
        return candidates(values).some((value) => set.has(value));
    }
    return list.some((wanted) => equals(values, wanted));
};

const TYPES = {
    string: (v) => typeof v === 'string',
    objectId: (v) => v?._bsontype === 'ObjectId',
    date: (v) => v instanceof Date,
};

const OPERATORS = {
    $eq: equals,
    $ne: (values, wanted) => !equals(values, wanted),
    $in: isOneOf,
    $nin: (values, list) => !isOneOf(values, list),
    $gt: (values, wanted) => compare(values, wanted, (a, b) => a > b),
    $gte: (values, wanted) => compare(values, wanted, (a, b) => a >= b),
    $lt: (values, wanted) => compare(values, wanted, (a, b) => a < b),
    $lte: (values, wanted) => compare(values, wanted, (a, b) => a <= b),
    $exists: (values, wanted) => (values.length > 0) === Boolean(wanted),
    $size: (values, wanted) => values.some((v) => Array.isArray(v) && v.length === wanted),
    $all: (values, list) => list.every((wanted) => equals(values, wanted)),
    $elemMatch: (values, filter) => values.some((v) => Array.isArray(v) && v.some((item) => matches(item, filter))),
    $regex: (values, wanted, condition) => equals(values, new RegExp(wanted, condition.$options || wanted.flags || '')),
    $options: () => true,
    $type: (values, type) => {
        if (!TYPES[type]) throw new Error(`fakeMongo: $type ${type} is not known`);
        return candidates(values).some(TYPES[type]);
    },
};

const isCondition = (wanted) => isPlain(wanted) && Object.keys(wanted).some((name) => name.startsWith('$'));

const fits = (values, wanted) => {
    if (!isCondition(wanted)) return equals(values, wanted);
    return Object.entries(wanted).every(([operator, operand]) => {
        if (!OPERATORS[operator]) throw new Error(`fakeMongo: ${operator} is not known`);
        return OPERATORS[operator](values, operand, wanted);
    });
};

export const matches = (doc, filter = {}) => Object.entries(filter).every(([key, wanted]) => {
    if (key === '$or') return wanted.some((part) => matches(doc, part));
    if (key === '$and') return wanted.every((part) => matches(doc, part));
    if (key === '$nor') return !wanted.some((part) => matches(doc, part));
    if (key.startsWith('$')) throw new Error(`fakeMongo: ${key} is not known`);
    return fits(valuesAt(doc, key), wanted);
});

const read = (doc, path) => path.split('.').reduce((value, key) => value?.[key], doc);
const write = (doc, path, value) => {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((at, key) => (at[key] ??= {}), doc);
    if (value === undefined) delete target[last];
    else target[last] = value;
};

const listOf = (value) => (isPlain(value) && value.$each ? value.$each : [value]);

const UPDATES = {
    $set: (doc, path, value) => write(doc, path, value),
    $unset: (doc, path) => write(doc, path, undefined),
    $currentDate: (doc, path) => write(doc, path, new Date()),
    $inc: (doc, path, value) => write(doc, path, (read(doc, path) || 0) + value),
    $push: (doc, path, value) => write(doc, path, [...(read(doc, path) || []), ...listOf(value)]),
    $addToSet: (doc, path, value) => {
        const next = [...(read(doc, path) || [])];
        for (const item of listOf(value)) if (!next.some((other) => same(other, item))) next.push(item);
        write(doc, path, next);
    },
    $pull: (doc, path, value) => {
        const list = read(doc, path);
        if (!Array.isArray(list)) return;
        const gone = (item) => {
            if (isCondition(value)) return fits([item], value);
            return isPlain(value) ? matches(item, value) : same(item, value);
        };
        write(doc, path, list.filter((item) => !gone(item)));
    },
};

const applyUpdate = (doc, update, { inserting = false } = {}) => {
    for (const [operator, fields] of Object.entries(update)) {
        if (operator === '$setOnInsert') {
            if (inserting) for (const [path, value] of Object.entries(fields)) write(doc, path, value);
            continue;
        }
        if (!UPDATES[operator]) throw new Error(`fakeMongo: ${operator} is not known`);
        for (const [path, value] of Object.entries(fields)) UPDATES[operator](doc, path, value);
    }
};

const project = (doc, projection) => {
    const fields = Object.entries(projection || {});
    const wanted = fields.filter(([name, on]) => on && name !== '_id').map(([name]) => name);
    if (!wanted.length && projection?._id) return { _id: doc._id };
    if (!wanted.length) {
        for (const [path] of fields) write(doc, path, undefined);
        return doc;
    }
    // Whole top-level fields: more than was asked for, never less.
    const out = projection._id === 0 ? {} : { _id: doc._id };
    for (const path of wanted) {
        const top = path.split('.')[0];
        if (doc[top] !== undefined) out[top] = doc[top];
    }
    return out;
};

const ordered = (docs, sort) => {
    const keys = sort instanceof Map ? [...sort.entries()] : Object.entries(sort || {});
    if (!keys.length) return docs;
    const rows = docs.map((doc) => ({ doc, values: keys.map(([path]) => comparable(read(doc, path))) }));
    rows.sort((a, b) => {
        for (const [i, [, direction]] of keys.entries()) {
            const x = a.values[i];
            const y = b.values[i];
            if (x === y) continue;
            const order = x === null ? -1 : y === null ? 1 : x > y ? 1 : -1;
            return order * (Number(direction) || 1);
        }
        return 0;
    });
    return rows.map((row) => row.doc);
};

const uniqueIndexes = (model) => model.schema.indexes()
    .filter(([, options]) => options?.unique)
    .map(([fields, options]) => ({ names: Object.keys(fields), only: options.partialFilterExpression || null, sparse: Boolean(options.sparse) }));

export const fakeMongo = (mock, models) => {
    const db = {};
    for (const model of models) {
        const rows = [];
        const calls = [];
        const indexes = uniqueIndexes(model);
        const store = { rows, calls, fail: null };
        db[model.modelName] = store;

        const checkUnique = (candidate) => {
            for (const { names, only, sparse } of indexes) {
                if (only && !matches(candidate, only)) continue;
                if (sparse && names.every((name) => read(candidate, name) === undefined)) continue;
                const taken = rows.some((row) => row._id !== candidate._id && !same(row._id, candidate._id) &&
                    (!only || matches(row, only)) && names.every((name) => same(read(row, name), read(candidate, name))));
                if (taken) {
                    throw Object.assign(new Error(`E11000 duplicate key error collection: test.${model.collection.name}`), {
                        name: 'MongoServerError', code: 11000, keyPattern: Object.fromEntries(names.map((name) => [name, 1])),
                    });
                }
            }
        };

        const begin = async (name, ...args) => {
            await new Promise((resolve) => { setImmediate(resolve); });
            calls.push({ name, args });
            if (store.fail?.(name, ...args)) throw new Error(`fakeMongo: ${model.modelName}.${name} was told to fail`);
        };

        const insert = (doc) => {
            const row = copy(doc);
            row._id ??= new mongoose.Types.ObjectId();
            checkUnique(row);
            rows.push(row);
            return row;
        };
        const change = (row, update) => {
            const next = copy(row);
            applyUpdate(next, copy(update));
            checkUnique(next);
            const changed = JSON.stringify(next) !== JSON.stringify(row);
            for (const key of Object.keys(row)) delete row[key];
            Object.assign(row, next);
            return changed;
        };
        const upsert = (filter, update) => {
            const seed = Object.fromEntries(Object.entries(filter).filter(([key, value]) => !key.startsWith('$') && !isPlain(value)));
            const row = copy(seed);
            applyUpdate(row, copy(update), { inserting: true });
            return insert(row);
        };
        const remove = (list) => {
            for (const row of list) rows.splice(rows.indexOf(row), 1);
            return list.length;
        };
        const select = (filter, options = {}) => {
            let found = ordered(rows.filter((row) => matches(row, filter)), options.sort);
            if (options.skip) found = found.slice(options.skip);
            if (options.limit) found = found.slice(0, options.limit);
            return found.map((row) => project(copy(row), options.projection));
        };

        const driver = {
            insertOne: async (doc) => {
                await begin('insertOne', doc);
                return { acknowledged: true, insertedId: insert(doc)._id };
            },
            insertMany: async (docs) => {
                await begin('insertMany', docs);
                const ids = docs.map((doc) => insert(doc)._id);
                return { acknowledged: true, insertedCount: ids.length, insertedIds: { ...ids } };
            },
            findOne: async (filter, options = {}) => {
                await begin('findOne', filter, options);
                return select(filter, { ...options, limit: 1 })[0] || null;
            },
            find: (filter, options = {}) => {
                let found = null;
                const load = async () => {
                    if (!found) {
                        await begin('find', filter, options);
                        found = select(filter, options);
                    }
                    return found;
                };
                return {
                    toArray: async () => load(),
                    next: async () => (await load()).shift() ?? null,
                    close: async () => {},
                    on() { return this; },
                    once() { return this; },
                };
            },
            updateOne: async (filter, update, options = {}) => {
                await begin('updateOne', filter, update, options);
                const row = rows.find((item) => matches(item, filter));
                if (row) return { acknowledged: true, matchedCount: 1, modifiedCount: change(row, update) ? 1 : 0, upsertedCount: 0, upsertedId: null };
                if (!options.upsert) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
                return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: upsert(filter, update)._id };
            },
            updateMany: async (filter, update) => {
                await begin('updateMany', filter, update);
                const found = rows.filter((row) => matches(row, filter));
                return { acknowledged: true, matchedCount: found.length, modifiedCount: found.filter((row) => change(row, update)).length };
            },
            deleteOne: async (filter) => {
                await begin('deleteOne', filter);
                return { acknowledged: true, deletedCount: remove(rows.filter((row) => matches(row, filter)).slice(0, 1)) };
            },
            deleteMany: async (filter) => {
                await begin('deleteMany', filter);
                const kept = rows.filter((row) => !matches(row, filter));
                const deletedCount = rows.length - kept.length;
                rows.length = 0;
                for (const row of kept) rows.push(row);
                return { acknowledged: true, deletedCount };
            },
            findOneAndUpdate: async (filter, update, options = {}) => {
                await begin('findOneAndUpdate', filter, update, options);
                const row = ordered(rows.filter((item) => matches(item, filter)), options.sort)[0];
                if (!row) return options.upsert ? copy(upsert(filter, update)) : null;
                const before = copy(row);
                change(row, update);
                return project(options.returnDocument === 'after' ? copy(row) : before, options.projection);
            },
            findOneAndDelete: async (filter) => {
                await begin('findOneAndDelete', filter);
                const row = rows.find((item) => matches(item, filter));
                if (!row) return null;
                remove([row]);
                return copy(row);
            },
            countDocuments: async (filter) => {
                await begin('countDocuments', filter);
                return rows.filter((row) => matches(row, filter)).length;
            },
            distinct: async (field, filter = {}) => {
                await begin('distinct', field, filter);
                const seen = new Map();
                for (const row of rows.filter((item) => matches(item, filter))) {
                    for (const value of valuesAt(row, field)) seen.set(String(comparable(value)), value);
                }
                return [...seen.values()];
            },
            aggregate: () => { throw new Error(`fakeMongo: aggregate on ${model.modelName} is not known; mock it in the test`); },
        };
        for (const [name, method] of Object.entries(driver)) mock.method(model.collection, name, method);
        // Or a cursor would wait for a connection that never comes.
        mock.method(model.collection, '_shouldBufferCommands', () => false);

        store.add = (fields) => insert(new model(fields).toObject({ depopulate: true, virtuals: false }));
        store.raw = (fields) => insert(fields);
        store.one = (filter = {}) => rows.find((row) => matches(row, filter)) || null;
    }
    return db;
};
