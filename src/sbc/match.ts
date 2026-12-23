// Shape lookup — finds what is known about a plain object's key list without hashing, sorting or
// allocating.
//
// A trie keyed on own keys in insertion order. Property names are internalized strings, so each
// step is a pointer comparison, and any number of live shapes costs the same.

import type { Shape } from './shapes';


type ShapeNode = {
    child: ShapeNode | null;
    key: string | null;
    more: Map<string, ShapeNode> | null;
    // Undefined until a codec resolves this key list; null when its records carry their keys.
    shape: Shape | null | undefined;
};

type ShapeTrie = {
    nodes: number;
    root: ShapeNode;
};


// Record-like objects with dynamic keys would otherwise grow the trie without bound.
const MAX_NODES = 16384;


let objectProto = Object.prototype;


function createNode(): ShapeNode {
    return { child: null, key: null, more: null, shape: undefined };
}


function createTrie(): ShapeTrie {
    return { nodes: 0, root: createNode() };
}


// Returns null when for-in could surface keys the object does not own (a custom prototype, or a
// polluted Object.prototype) — callers then work from Object.keys instead.
function findNode(trie: ShapeTrie, obj: Record<string, unknown>): ShapeNode | null {
    let proto = Object.getPrototypeOf(obj) as object | null;

    if (proto !== objectProto && proto !== null && Object.getPrototypeOf(proto) !== null) {
        return null;
    }

    for (let _ in proto as object) {
        return null;
    }

    let node = trie.root;

    for (let key in obj) {
        if (node.key === key) {
            node = node.child!;
        }
        else {
            node = node.more?.get(key) ?? addNode(trie, node, key);
        }
    }

    return node;
}


function addNode(trie: ShapeTrie, parent: ShapeNode, key: string): ShapeNode {
    let node = createNode();

    if (++trie.nodes > MAX_NODES) {
        // Start over rather than track recency. `parent` stays valid for the walk in progress,
        // it is simply no longer reachable from the new root.
        trie.nodes = 0;
        trie.root = createNode();
    }

    if (parent.key === null) {
        parent.child = node;
        parent.key = key;
    }
    else {
        (parent.more ??= new Map()).set(key, node);
    }

    return node;
}


export { createTrie, findNode };
export type { ShapeNode, ShapeTrie };
