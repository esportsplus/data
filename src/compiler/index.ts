import type { ImportIntent, ReplacementIntent, TransformContext, TransformResult } from '@esportsplus/typescript/compiler';
import { ts } from '@esportsplus/typescript';
import { ast, references, uid } from '@esportsplus/typescript/compiler';
import { PACKAGE_NAME } from '../constants';
import { analyzeRootType, analyzeType, type AnalyzedType } from './type-analyzer';
import { NON_STATIC, extractConfig, peelAnnotations } from './json-schema-constraints';
import { default as validators, type BrandedValidator } from './validators';
import { generateJsonSchema } from '../json-schema';
import { generateValidator, type ConfigValidator, type PropertyDefault } from './validator';
import type { Annotations, JsonSchema } from '../types';


// A consumable call no pass consumed, a survivor if its receiver is the package's validator
type Candidate = {
    receiver: ts.Expression;
    survivor: Survivor;
};


// A property of the config object and its validators, named but not yet classified
type ConfiguredProperty = {
    key: string;
    validators: { base: ts.Expression; name: string }[];
};


type DetectedCall = {
    configArg?: ts.Expression;
    errorMessagesType?: ts.TypeNode;
    method: 'build' | 'toJsonSchema';
    node: ts.CallExpression;
    receiver: ts.Expression;
    typeArg: ts.TypeNode;
};


type IsValidator = (expression: ts.Expression) => Promise<boolean>;


type ParsedConfig = {
    hasAsync: boolean;
    hoisted: string[];
    map?: Map<string, ConfigValidator[]>;
};


type Survivor = {
    column: number;
    line: number;
    method: 'build' | 'set' | 'toJsonSchema';
    node: ts.CallExpression;
};


async function extractMessages(type: ts.Type, parts: string[], messages: Map<string, string>, checker: ts.Checker): Promise<void> {
    if (type.isStringLiteralType()) {
        messages.set(parts.join('.'), type.value);
        return;
    }

    if (type.flags & ts.TypeFlags.Object) {
        let properties = await checker.getPropertiesOfType(type),
            types: (ts.Type | undefined)[] = await Promise.all(properties.map((property) => checker.getTypeOfSymbol(property)));

        for (let i = 0, n = properties.length; i < n; i++) {
            let prop = properties[i],
                propType = types[i];

            // Custom messages are cosmetic overrides - an unresolvable member contributes no
            // message and the generated validator falls back to its default text.
            if (propType !== undefined) {
                await extractMessages(propType, [...parts, prop.name], messages, checker);
            }
        }
    }
}

async function isAsyncExpression(node: ts.Expression, checker: ts.Checker): Promise<boolean> {
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) {
            return true;
        }

        if (node.body && ast.test(node.body, ts.isAwaitExpression)) {
            return true;
        }
    }

    // Inline syntax is not the only source of asyncness: an identifier bound to an async
    // function (or any callable whose declared return is a Promise) must be awaited too.
    // Classify from the call signature's return type so the misdetection cannot recur.
    let type = await checker.getTypeAtLocation(node);

    if (type === undefined) {
        return false;
    }

    let signatures = await checker.getSignaturesOfType(type, ts.SignatureKind.Call);

    if (signatures.length === 0) {
        return false;
    }

    let returnType = await checker.getReturnTypeOfSignature(signatures[0]);

    return returnType !== undefined && await isPromiseType(returnType);
}

async function isPromiseType(type: ts.Type): Promise<boolean> {
    if (type.isUnionType()) {
        let constituents = await type.getTypes(),
            hasPromise = false;

        for (let i = 0, n = constituents.length; i < n; i++) {
            let constituent = constituents[i];

            if (isVoidLike(constituent)) {
                continue;
            }

            if (await isPromiseType(constituent)) {
                hasPromise = true;

                continue;
            }

            // A union that also admits a non-Promise value (e.g. Transformer<T>'s `T | Promise<T>`)
            // is not definitely async, so it must not force `await` + an `async` wrapper.
            return false;
        }

        return hasPromise;
    }

    let symbol = await type.getSymbol();

    return symbol !== undefined && symbol.name === 'Promise';
}

// A config entry is a transformer when its declared return type carries a value the compiler
// must assign back to the slot. Classify by the first call signature's return type: unwrap a
// `Promise<X>` wrapper, then treat a return whose every (union) constituent is void/undefined/never
// as an assertion. Anything else (a real value, `unknown`, an inferred inline-arrow body) is a
// transformer. An unresolved callee (no type, no signature) degrades to an assertion.
async function isTransformer(base: ts.Expression, checker: ts.Checker): Promise<boolean> {
    let type = await checker.getTypeAtLocation(base);

    if (type === undefined) {
        return false;
    }

    let signatures = await checker.getSignaturesOfType(type, ts.SignatureKind.Call);

    if (signatures.length === 0) {
        return false;
    }

    let returnType = await checker.getReturnTypeOfSignature(signatures[0]);

    if (returnType === undefined) {
        return false;
    }

    let constituents = returnType.isUnionType() ? await returnType.getTypes() : [returnType],
        unwrapped = await Promise.all(constituents.map((constituent) => unwrapPromise(constituent, checker)));

    return unwrapped.some((constituent) => !isVoidLike(constituent));
}

function isVoidLike(type: ts.Type): boolean {
    return (type.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Never)) !== 0;
}

async function unwrapPromise(type: ts.Type, checker: ts.Checker): Promise<ts.Type> {
    let symbol = await type.getSymbol();

    if (symbol !== undefined && symbol.name === 'Promise' && type.isTypeReference()) {
        let args = await checker.getTypeArguments(type);

        if (args.length > 0) {
            return args[0];
        }
    }

    return type;
}

// A config expression is hoisted to module scope, which is only sound when it neither
// references a function-local binding (invisible there) nor - for an eagerly-evaluated
// expression - a module lexical declared after the hoist point (TDZ). `checkConfigScope`
// refuses to emit rather than silently produce a module-level reference that cannot resolve.
type HoistReference = {
    eager: boolean;
    node: ts.Identifier;
};

async function checkConfigScope(expr: ts.Expression, sourceFile: ts.SourceFile, checker: ts.Checker, hoisting: boolean): Promise<void> {
    let start = expr.getStart(sourceFile),
        end = expr.getEnd(),
        references: HoistReference[] = [];

    collectHoistReferences(expr, true, references);

    if (references.length === 0) {
        return;
    }

    let symbols = await checker.getSymbolAtLocation(references.map((reference) => reference.node)),
        resolved: (ts.Node | undefined)[][] = await Promise.all(
            symbols.map((symbol) => Promise.all((symbol?.declarations ?? []).map((declaration) => declaration.resolve())))
        );

    for (let i = 0, n = references.length; i < n; i++) {
        let declarations = resolved[i],
            reference = references[i];

        for (let j = 0, m = declarations.length; j < m; j++) {
            let declaration = declarations[j];

            // Another file's declaration is initialized before this module runs, and its offsets mean nothing here
            if (declaration === undefined || declaration.getSourceFile().fileName !== sourceFile.fileName) {
                continue;
            }

            let position = sourceFile.getLineAndCharacterOfPosition(reference.node.getStart());

            // Bound inside the config expression itself (an arrow parameter, say) - safe.
            if (declaration.getStart(sourceFile) >= start && declaration.getEnd() <= end) {
                continue;
            }

            if (hasFunctionAncestor(declaration)) {
                throw new Error(
                    `${PACKAGE_NAME}: validator config references the function-local binding '${reference.node.text}' ` +
                    `at ${sourceFile.fileName}:${position.line + 1}:${position.character + 1} - move the build to module scope or lift the binding to module scope`
                );
            }

            if (hoisting && reference.eager && isLexicalDeclaration(declaration)) {
                throw new Error(
                    `${PACKAGE_NAME}: validator config references '${reference.node.text}' before its initialization ` +
                    `at ${sourceFile.fileName}:${position.line + 1}:${position.character + 1} - the config factory is hoisted above this declaration`
                );
            }
        }
    }
}

// Walk only value references: property names, property-access member names and the contents
// of nested functions (which run later) are excluded or marked non-eager.
function collectHoistReferences(node: ts.Node, eager: boolean, out: HoistReference[]): void {
    if (ts.isIdentifier(node)) {
        out.push({ eager, node });

        return;
    }

    if (ts.isPropertyAccessExpression(node)) {
        collectHoistReferences(node.expression, eager, out);

        return;
    }

    if (ts.isPropertyAssignment(node)) {
        if (ts.isComputedPropertyName(node.name)) {
            collectHoistReferences(node.name.expression, eager, out);
        }

        collectHoistReferences(node.initializer, eager, out);

        return;
    }

    if (ts.isShorthandPropertyAssignment(node)) {
        if (ts.isIdentifier(node.name)) {
            out.push({ eager, node: node.name });
        }

        return;
    }

    // A function value is created eagerly, but its body and parameter defaults run later:
    // references there are not subject to the TDZ, though a function-local binding from the
    // enclosing scope is still invisible to the hoisted closure.
    if (ts.isFunctionLikeDeclaration(node)) {
        node.forEachChild((child) => collectHoistReferences(child, false, out));

        return;
    }

    node.forEachChild((child) => collectHoistReferences(child, eager, out));
}

function computedPropertyKey(name: ts.PropertyName): string | null {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }

    if (ts.isComputedPropertyName(name)) {
        let expr = name.expression;

        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isNumericLiteral(expr)) {
            return expr.text;
        }
    }

    return null;
}

function hasFunctionAncestor(node: ts.Node): boolean {
    let current: ts.Node | undefined = node.parent;

    while (current !== undefined && !ts.isSourceFile(current)) {
        if (ts.isFunctionLikeDeclaration(current)) {
            return true;
        }

        current = current.parent;
    }

    return false;
}

function isLexicalDeclaration(node: ts.Node): boolean {
    if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)) {
        return (node.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !== 0;
    }

    // A class or (non-const) enum emits a lexical/IIFE initializer that runs in statement
    // order; a hoisted config that reads it eagerly sees it uninitialized.
    return ts.isClassDeclaration(node) || ts.isEnumDeclaration(node);
}

// A bare identifier or dot-property chain evaluates to the same value at module scope and at
// validation time, so it is referenced in place instead of being hoisted (which would read a
// module lexical in its TDZ). Anything else is a factory call/arrow and is hoisted.
function isStableReference(expr: ts.Expression): boolean {
    if (ts.isIdentifier(expr)) {
        return true;
    }

    if (ts.isPropertyAccessExpression(expr)) {
        return isStableReference(expr.expression);
    }

    return false;
}

// Per-property config: parse the ValidatorConfig object literal, hoist each validator
// expression to a module-level const (factory calls run once at module eval), and record
// the hoisted name + AST-derived asyncness so the generator can invoke it per property.
// A stable reference is instead used in place. Unsupported forms (a non-object config, a
// spread, a dynamic computed key) are compile errors - never a silently dropped config.
async function parseConfig(configArg: ts.Expression, analyzed: AnalyzedType, sourceFile: ts.SourceFile, checker: ts.Checker): Promise<ParsedConfig> {
    if (!ts.isObjectLiteralExpression(configArg)) {
        throw new Error(`${PACKAGE_NAME}: validator config must be an inline object literal at ${sourceFile.fileName}; a variable, spread or function argument is not supported`);
    }

    let configured: ConfiguredProperty[] = [],
        entries = configArg.properties,
        hasAsync = false,
        hoisted: string[] = [],
        map = new Map<string, ConfigValidator[]>(),
        propertyNames = new Set<string>();

    for (let i = 0, n = analyzed.properties.length; i < n; i++) {
        propertyNames.add(analyzed.properties[i].name);
    }

    for (let i = 0, n = entries.length; i < n; i++) {
        let entry = entries[i];

        if (ts.isSpreadAssignment(entry)) {
            throw new Error(`${PACKAGE_NAME}: validator config spread properties are not supported in ${sourceFile.fileName}; list each property explicitly`);
        }

        let key: string | null = null,
            initializer: ts.Expression,
            direct = false;

        if (ts.isShorthandPropertyAssignment(entry)) {
            if (!ts.isIdentifier(entry.name)) {
                throw new Error(`${PACKAGE_NAME}: validator config shorthand key is not an identifier at ${sourceFile.fileName}`);
            }

            key = entry.name.text;
            initializer = entry.name;
            direct = true;
        }
        else if (ts.isPropertyAssignment(entry)) {
            key = computedPropertyKey(entry.name);
            initializer = entry.initializer;

            if (key === null) {
                throw new Error(`${PACKAGE_NAME}: validator config computed key must be a static string at ${sourceFile.fileName}`);
            }
        }
        else {
            throw new Error(`${PACKAGE_NAME}: validator config entries must be property assignments at ${sourceFile.fileName}`);
        }

        if (key === null || !propertyNames.has(key)) {
            continue;
        }

        let expressions = ts.isArrayLiteralExpression(initializer)
                ? initializer.elements
                : [initializer],
            validators: ConfiguredProperty['validators'] = [];

        for (let j = 0, m = expressions.length; j < m; j++) {
            let expression = expressions[j];

            if (ts.isSpreadElement(expression) || ts.isOmittedExpression(expression)) {
                throw new Error(`${PACKAGE_NAME}: validator config arrays do not support spread or omitted elements at ${sourceFile.fileName}`);
            }

            let base = peelAnnotations(expression, sourceFile).base,
                name: string;

            if (direct || isStableReference(base)) {
                await checkConfigScope(base, sourceFile, checker, false);
                name = base.getText(sourceFile);
            }
            else {
                await checkConfigScope(base, sourceFile, checker, true);

                let variable = uid('v');

                hoisted.push(`const ${variable} = ${base.getText(sourceFile)};`);
                name = variable;
            }

            validators.push({ base, name });
        }

        configured.push({ key, validators });
    }

    // Names are assigned in source order above; the classification of every validator is asked at once
    let classified = await Promise.all(configured.map(({ validators }) => Promise.all(
            validators.map(({ base }) => Promise.all([isAsyncExpression(base, checker), isTransformer(base, checker)]))
        )));

    for (let i = 0, n = configured.length; i < n; i++) {
        let { key, validators } = configured[i],
            assertions: ConfigValidator[] = [],
            transformers: ConfigValidator[] = [];

        for (let j = 0, m = validators.length; j < m; j++) {
            let [async, transform] = classified[i][j];

            (transform ? transformers : assertions).push({ async, name: validators[j].name, transform });

            if (async) {
                hasAsync = true;
            }
        }

        // Every transformer runs before every assertion regardless of authored order, so a later
        // assertion validates the replaced value; source order is preserved within each group.
        let configValidators = [...transformers, ...assertions];

        if (configValidators.length > 0) {
            map.set(key, configValidators);
        }
    }

    return { hasAsync, hoisted, map };
}

function foldAnnotations(annotations: Map<string, Annotations>, constraints: Map<string, JsonSchema>): Map<string, JsonSchema> {
    let folded = new Map<string, JsonSchema>(),
        names = new Set<string>();

    for (let name of constraints.keys()) {
        names.add(name);
    }

    for (let name of annotations.keys()) {
        names.add(name);
    }

    for (let name of names) {
        let annotation = annotations.get(name),
            constraint = constraints.get(name),
            fragment: Record<string, unknown> = {};

        if (annotation?.meta !== undefined) {
            Object.assign(fragment, annotation.meta);
        }

        if (constraint !== undefined) {
            Object.assign(fragment, constraint);
        }

        if (annotation?.description !== undefined) {
            fragment.description = annotation.description;
        }

        if (annotation?.default !== undefined && annotation.default.schema !== NON_STATIC) {
            fragment.default = annotation.default.schema;
        }

        if (Object.keys(fragment).length > 0) {
            folded.set(name, fragment as JsonSchema);
        }
    }

    return folded;
}

async function transform(call: DetectedCall, ctx: TransformContext, validators: Map<string, BrandedValidator>): Promise<{ code: string; hoisted: string[]; schema: string }> {
    let analyzed = await analyzeType(call.typeArg, ctx.checker),
        messages = new Map<string, string>(),
        root = await analyzeRootType(call.typeArg, ctx.checker);

    if (call.errorMessagesType) {
        let messagesType = await ctx.checker.getTypeAtLocation(call.errorMessagesType);

        if (messagesType !== undefined) {
            await extractMessages(messagesType, [], messages, ctx.checker);
        }
    }

    let config = call.configArg
            ? await parseConfig(call.configArg, analyzed, ctx.sourceFile, ctx.checker)
            : undefined,
        defaults = new Map<string, PropertyDefault>(),
        extracted = call.configArg
            ? await extractConfig(call.configArg, root, ctx.sourceFile, ctx.checker)
            : { annotations: new Map<string, Annotations>(), constraints: new Map<string, JsonSchema>() },
        folded = foldAnnotations(extracted.annotations, extracted.constraints),
        hoisted: string[] = config?.hoisted ? [...config.hoisted] : [];

    for (let [name, annotation] of extracted.annotations) {
        if (annotation.default !== undefined) {
            let source = annotation.default.source,
                variable = uid('default');

            hoisted.push(`const ${variable} = ${annotation.default.fresh ? `() => (${source})` : source};`);
            defaults.set(name, { fresh: annotation.default.fresh, name: variable });
        }
    }

    return {
        code: generateValidator(
            analyzed,
            {
                brandValidators: validators,
                customMessages: messages,
                hasAsync: config?.hasAsync ?? false
            },
            config?.map,
            defaults
        ),
        hoisted,
        schema: generateJsonSchema(root, folded.size > 0 ? folded : undefined)
    };
}

// Every <receiver>.<build|toJsonSchema><T>() call, in source order
function collectCalls(node: ts.Node, found: DetectedCall[]): void {
    if (ts.isCallExpression(node) && node.typeArguments && node.typeArguments.length > 0) {
        let expr = node.expression;

        if (ts.isPropertyAccessExpression(expr) && (expr.name.text === 'build' || expr.name.text === 'toJsonSchema')) {
            let detected: DetectedCall = {
                    method: expr.name.text,
                    node,
                    receiver: expr.expression,
                    typeArg: node.typeArguments[0]
                };

            if (node.typeArguments.length > 1) {
                detected.errorMessagesType = node.typeArguments[1];
            }

            if (node.arguments.length > 0) {
                detected.configArg = node.arguments[0];
            }

            found.push(detected);
        }
    }

    node.forEachChild(n => collectCalls(n, found));
}

// <validator>.<m><T>() through any binding: import, alias, barrel, namespace
async function detect(sourceFile: ts.SourceFile, isValidator: IsValidator): Promise<Map<ts.CallExpression, DetectedCall>> {
    let calls = new Map<ts.CallExpression, DetectedCall>(),
        found: DetectedCall[] = [];

    collectCalls(sourceFile, found);

    let matched = await Promise.all(found.map(({ receiver }) => isValidator(receiver)));

    for (let i = 0, n = found.length; i < n; i++) {
        if (matched[i]) {
            calls.set(found[i].node, found[i]);
        }
    }

    return calls;
}

// Self-assertion scanner: a "survivor" is a consumable call site - validator.<build|set|toJsonSchema>()
// reached through the package's own binding (plain, aliased, or namespace form) - that the transform
// did NOT consume (e.g. a build/toJsonSchema call missing its type argument, or an unregistered set).
// The base-binding check mirrors detect()/validators.collect() exactly, so anything those intentionally
// leave (namespace-only access, non-package look-alikes) is never flagged; only genuinely-missed sites
// that would otherwise ship dead config and throw from the runtime stub at call time.
function collectSurvivors(node: ts.Node, sourceFile: ts.SourceFile, consumed: Set<ts.Node>, candidates: Candidate[]): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        let expr = node.expression,
            method = expr.name.text;

        if ((method === 'build' || method === 'set' || method === 'toJsonSchema') && !consumed.has(node)) {
            let position = sourceFile.getLineAndCharacterOfPosition(node.getStart());

            candidates.push({
                receiver: expr.expression,
                survivor: {
                    column: position.character + 1,
                    line: position.line + 1,
                    method,
                    node
                }
            });
        }
    }

    node.forEachChild(child => collectSurvivors(child, sourceFile, consumed, candidates));
}

// A use of `validator` the compiler lowers: the receiver of a build/set/toJsonSchema call, or a
// const alias of the whole object (`const v = validator`, `const { validator: v } = ns`), whose
// own uses are sites in turn. Anything else would reach the runtime stub, which throws.
function isLowered(site: ts.Node): boolean {
    let parent = site.parent;

    if (!parent) {
        return false;
    }

    if (ts.isPropertyAccessExpression(parent)) {
        let method = parent.name.text;

        return parent.expression === site &&
            (method === 'build' || method === 'set' || method === 'toJsonSchema') &&
            parent.parent !== undefined &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent;
    }

    let declaration: ts.Node | undefined;

    if (ts.isVariableDeclaration(parent) && parent.initializer === site && ts.isIdentifier(parent.name)) {
        declaration = parent;
    }
    else if (ts.isBindingElement(parent) && parent.propertyName === site && parent.name !== undefined && ts.isIdentifier(parent.name)) {
        declaration = parent;

        while (declaration && !ts.isVariableDeclaration(declaration)) {
            declaration = declaration.parent;
        }
    }

    return declaration !== undefined &&
        declaration.parent !== undefined &&
        ts.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
}

// `validator`, or the member access naming it (`ns.validator`, `ns['validator']`)
function siteOf(identifier: ts.Node): ts.Node {
    let parent = identifier.parent!;

    if (
        (ts.isPropertyAccessExpression(parent) && parent.name === identifier) ||
        (ts.isElementAccessExpression(parent) && parent.argumentExpression === identifier)
    ) {
        return parent;
    }

    return identifier;
}


const findUntransformed = async (sourceFile: ts.SourceFile, isValidator: IsValidator, consumed: Set<ts.Node>): Promise<Survivor[]> => {
    let candidates: Candidate[] = [];

    collectSurvivors(sourceFile, sourceFile, consumed, candidates);

    let matched = await Promise.all(candidates.map(({ receiver }) => isValidator(receiver)));

    return candidates.filter((_, i) => matched[i]).map(({ survivor }) => survivor);
};


// No text patterns: a module can reach `validator` under any name (a barrel's rename, a default
// re-export, a namespace), so every module is resolved against the program
export default {
    transform: async (ctx: TransformContext): Promise<TransformResult> => {
        let { checker, program, sourceFile } = ctx,
            declarations = await references.exported(checker, program, PACKAGE_NAME, 'validator'),
            targets = new Set(declarations.map(references.key));

        if (targets.size === 0) {
            return {};
        }

        let origins = [...await references.origins(checker, program, sourceFile)],
            held = await Promise.all(origins.map(([, origin]) => references.holds(checker, program, origin, targets))),
            dependencies = new Set<string>(),
            escapes: ts.Node[] = [],
            self = sourceFile.fileName.toLowerCase(),
            used = false;

        for (let i = 0, n = origins.length; i < n; i++) {
            if (!held[i]) {
                continue;
            }

            let [identifier, origin] = origins[i],
                site = siteOf(identifier);

            used = true;

            for (let file of [...origin.through, origin.declaration.path]) {
                if (file.toLowerCase() !== self) {
                    dependencies.add(file);
                }
            }

            if (!isLowered(site)) {
                escapes.push(site);
            }
        }

        if (!used) {
            return {};
        }

        if (escapes.length > 0) {
            let lines = escapes.map(node => {
                    let position = sourceFile.getLineAndCharacterOfPosition(node.getStart());

                    return `  ${sourceFile.fileName}:${position.line + 1}:${position.character + 1}  ${(node.parent ?? node).getText(sourceFile).split('\n')[0]}`;
                });

            throw new Error(
                `${PACKAGE_NAME}: validator is compiled away, so it can only be used as validator.build<T>(), ` +
                `validator.toJsonSchema<T>() or validator.set(...) (or through a const alias); it cannot be used as a value:\n${lines.join('\n')}`
            );
        }

        let isValidator: IsValidator = (expression) => references.denotes(checker, program, expression, targets),
            registrations = await validators.collect(sourceFile, checker, program, declarations),
            detected = await detect(sourceFile, isValidator);

        // Self-assertion: every consumable call site reached through the package binding must have been
        // consumed above. A survivor means detect()/collect() silently missed it - fail the BUILD naming
        // file:line:col instead of shipping a call the runtime stub throws on (C9-class hardening).
        let consumed = new Set<ts.Node>(detected.keys());

        for (let i = 0, n = registrations.nodes.length; i < n; i++) {
            consumed.add(registrations.nodes[i].expression);
        }

        let survivors = await findUntransformed(sourceFile, isValidator, consumed);

        if (survivors.length > 0) {
            let survivor = survivors[0];

            throw new Error(
                `${PACKAGE_NAME}: untransformed ${survivor.method} call at ${ctx.sourceFile.fileName}:${survivor.line}:${survivor.column} ` +
                `— the validation plugin did not consume this validator.${survivor.method}() call site`
            );
        }

        if (detected.size === 0 && registrations.nodes.length === 0) {
            return { dependencies: [...dependencies] };
        }

        for (let file of registrations.dependencies) {
            dependencies.add(file);
        }

        let brands = registrations.validators,
            builds = new Map<string, string>(),
            hoisted = new Map<string, string>(),
            intents: ImportIntent[] = [],
            prepend: string[] = [],
            remove: string[] = [],
            replacements: ReplacementIntent[] = [];

        // Every type is analyzed at once, for the calls below to read in source order: each names what it
        // emits as it goes, and a type that failed fails again under the first call that needs it
        await Promise.allSettled([...detected.values()].map((call) => analyzeRootType(call.typeArg, checker)));

        for (let [, call] of detected) {
            if (call.method === 'toJsonSchema') {
                let root = await analyzeRootType(call.typeArg, ctx.checker),
                    extracted = call.configArg
                        ? await extractConfig(call.configArg, root, ctx.sourceFile, ctx.checker)
                        : undefined,
                    folded = extracted
                        ? foldAnnotations(extracted.annotations, extracted.constraints)
                        : undefined,
                    text = generateJsonSchema(root, folded && folded.size > 0 ? folded : undefined),
                    name = hoisted.get(text);

                if (name === undefined) {
                    name = uid('schema');
                    hoisted.set(text, name);
                    prepend.push(`const ${name} = ${text};`);
                }

                let identifier = name;

                replacements.push({
                    generate: () => identifier,
                    node: call.node
                });
            }
            else {
                let callType = await ctx.checker.getTypeAtLocation(call.typeArg);

                // The build cache is keyed on the resolved type's identity, so an unresolvable
                // type argument would collapse distinct builds onto one key.
                if (callType === undefined) {
                    throw new Error(`${PACKAGE_NAME}: unable to resolve the type argument of a validator.build call in ${ctx.sourceFile.fileName}`);
                }

                let configText = call.configArg ? call.configArg.getText(ctx.sourceFile) : '',
                    // Key on the resolved type's identity, not its printed name: two same-named
                    // aliases in different scopes are distinct types and must not collapse.
                    typeIdentity = typeof callType.id === 'number' ? `#${callType.id}` : await ctx.checker.typeToString(callType),
                    buildKey = JSON.stringify([typeIdentity, configText]),
                    buildName = builds.get(buildKey);

                if (buildName === undefined) {
                    let generated: Awaited<ReturnType<typeof transform>>;

                    try {
                        generated = await transform(call, ctx, brands);
                    }
                    catch (e) {
                        let position = ctx.sourceFile.getLineAndCharacterOfPosition(call.node.getStart());

                        throw new Error(`${(e as Error).message}\n  ${ctx.sourceFile.fileName}:${position.line + 1}:${position.character + 1}`, { cause: e });
                    }

                    let schemaName = hoisted.get(generated.schema);

                    if (schemaName === undefined) {
                        schemaName = uid('schema');
                        hoisted.set(generated.schema, schemaName);
                        prepend.push(`const ${schemaName} = ${generated.schema};`);
                    }

                    for (let i = 0, n = generated.hoisted.length; i < n; i++) {
                        prepend.push(generated.hoisted[i]);
                    }

                    buildName = uid('build');
                    builds.set(buildKey, buildName);
                    prepend.push(`const ${buildName} = { toJsonSchema: () => ${schemaName}, validate: ${generated.code} };`);
                }

                let identifier = buildName;

                replacements.push({
                    generate: () => identifier,
                    node: call.node
                });
            }

        }

        for (let i = 0, n = registrations.nodes.length; i < n; i++) {
            replacements.push({
                generate: () => '',
                node: registrations.nodes[i]
            });
        }

        // Every validator reference is either replaced (build/toJsonSchema) or removed (set),
        // so the import is always dead once the file is transformed.
        remove.push('validator');

        intents.push({
            package: PACKAGE_NAME,
            remove
        });

        if (prepend.length > 0) {
            return { dependencies: [...dependencies], imports: intents, prepend, replacements };
        }

        return { dependencies: [...dependencies], imports: intents, replacements };
    }
};
export { findUntransformed };
