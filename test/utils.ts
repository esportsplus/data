import type { Plugin, ScratchResult } from '@esportsplus/typescript/compiler';
import { coordinator, languageService } from '@esportsplus/typescript/compiler';
import { compileFunction } from 'node:vm';
import plugin from '../src/compiler/index';


type GeneratedValidate = (input: unknown) => { ok: boolean; data: Record<string, unknown>; errors?: Array<{ message: string; path: string }> };


const EXPORT_PREFIX = /^\s*export\s+/;

const IMPORT_LINE = /^\s*import\b/;

const PACKAGE_IMPORT = "import { codec, validator } from '@esportsplus/data';\n";

const ROOT = process.cwd().replace(/\\/g, '/');

const FILE_NAME = ROOT + '/src/__compiler-fixture.ts';

const TYPE_LINE = /^\s*(export\s+)?type\b/;


// Fixtures must be modules so local type aliases such as Node do not merge with DOM globals.
function compile(code: string, fileName: string = FILE_NAME): Promise<ScratchResult> {
    return languageService.scratch(fileName, code + '\nexport {};');
}

function transformCode(code: string): Promise<string> {
    return transformRaw(PACKAGE_IMPORT + code);
}

// Same pipeline as transformCode without the package-import prefix, for cases that supply their
// own imports (or deliberately omit them).
function transformRaw(code: string): Promise<string> {
    return transformWith([plugin], code);
}

async function transformWith(plugins: Plugin[], code: string): Promise<string> {
    let { checker, program, sourceFile } = await compile(code),
        result = await coordinator.transform(plugins, code, sourceFile, { checker, program }, ROOT, new Map());

    return result.code;
}

// Transforms against the REAL project program (the tsconfig the vite/ts-patch plugins use),
// so package and relative imports resolve to their declared types — the scratch checker used by
// compile() collapses cross-module function aliases to `any`, which hides a config entry's return
// type and defeats transformer classification. `code` supplies its own imports; the fixture is a
// virtual file under src/ so `./…` specifiers resolve against sibling modules.
async function transformProject(code: string): Promise<string> {
    let configPath = languageService.findConfig(ROOT) ?? '',
        fileName = ROOT + '/src/__compiler-project-fixture.ts',
        updated = await languageService.update(configPath, fileName, code);

    try {
        let sourceFile = await updated.program.getSourceFile(fileName) ?? await languageService.parse(fileName, code),
            result = await coordinator.transform([plugin], code, sourceFile, { checker: updated.checker, program: updated.program }, ROOT, new Map());

        return result.code;
    }
    finally {
        updated.release();
        languageService.invalidate(configPath, fileName);
    }
}

// build<T>() now compiles to a hoisted plain object `{ toJsonSchema, validate }`, so unwrap
// the `.validate` member here — every pre-existing suite keeps its `v(input)` call shape. The
// hoisted validator body references sibling module-level consts (schema, config factories,
// default factories), so execute the emitted PRELUDE (imports dropped) up to and including the
// build POJO literal, then return that object's `validate`; user type declarations and the
// replaced call statement follow the POJO and are never evaluated.
async function createValidator(code: string): Promise<GeneratedValidate> {
    let transformed = await transformCode(code),
        match = transformed.match(/const\s+(\w+)\s*=\s*\{\s*toJsonSchema:/);

    if (!match || match.index === undefined) {
        throw new Error('Utils: could not locate build POJO in transformed code:\n' + transformed);
    }

    let depth = 0,
        end = 0,
        inString = false,
        name = match[1],
        open = transformed.indexOf('{', match.index),
        stringChar = '';

    for (let i = open, n = transformed.length; i < n; i++) {
        let char = transformed[i];

        if (inString) {
            if (char === stringChar && transformed[i - 1] !== '\\') {
                inString = false;
            }
        }
        else if (char === '"' || char === "'" || char === '`') {
            inString = true;
            stringChar = char;
        }
        else if (char === '{') {
            depth++;
        }
        else if (char === '}') {
            depth--;

            if (depth === 0) {
                end = i + 1;
                break;
            }
        }
    }

    let prelude = transformed.slice(0, end).replace(/^\s*import\b.*$/gm, '');

    return evaluate(`${prelude}\nreturn ${name}.validate;`) as GeneratedValidate;
}

// Runs generated code as a function body, with `injected` as its parameters.
function evaluate(body: string, injected: Record<string, unknown> = {}): unknown {
    let keys = Object.keys(injected),
        run = compileFunction(body, keys) as (...args: unknown[]) => unknown;

    return run(...keys.map((key) => injected[key]));
}

// Executes the WHOLE emitted module rather than extracting one binding, so a case can assert
// the behavior of every construct the pipeline emits (hoisted consts, config factories,
// stripped `validator.set` registrations, a build POJO and a toJsonSchema const side by side).
// `injected` supplies the runtime values the emitted module imports; `expression` names what
// to hand back.
async function evaluateModule(code: string, injected: Record<string, unknown> = {}, expression: string = 'validate'): Promise<unknown> {
    let body = (await transformCode(code))
            .split(String.fromCharCode(10))
            .filter((line) => !IMPORT_LINE.test(line) && !TYPE_LINE.test(line))
            .map((line) => line.replace(EXPORT_PREFIX, ''))
            .join(String.fromCharCode(10));

    return evaluate(body + String.fromCharCode(10) + 'return ' + expression + ';', injected);
}


export { compile, createValidator, evaluate, evaluateModule, transformCode, transformProject, transformRaw, transformWith };
