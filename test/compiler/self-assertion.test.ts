import { fileURLToPath } from 'node:url';
import { ts } from '@esportsplus/typescript';
import { references } from '@esportsplus/typescript/compiler';
import { describe, expect, it } from 'vitest';

import { findUntransformed } from '../../src/compiler/index';
import { assertNoResidue, scanBuildOutput } from '../../src/compiler/residue';
import { compile, transformRaw } from '../utils';
import { PACKAGE_NAME } from '../../src/constants';


let fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));


// Whether an expression resolves to the package's `validator`, through any binding
async function receiver(checker: ts.Checker, program: ts.Program): Promise<(expression: ts.Expression) => Promise<boolean>> {
    let targets = new Set((await references.exported(checker, program, PACKAGE_NAME, 'validator')).map(references.key));

    return (expression) => references.denotes(checker, program, expression, targets);
}


describe('Plugin self-assertion', () => {
    it('passes silently when the detected call is consumed', async () => {
        let code = await transformRaw(
            "import { validator } from '@esportsplus/data';\n" +
            'type User = { name: string };\n' +
            'const validate = validator.build<User>();\n'
        );

        expect(code).not.toContain('validator.build');
        expect(code).toContain('=>');
    });

    it('throws a named build-time error on a surviving aliased build call', async () => {
        let run = async () => await transformRaw(
            "import { validator as v } from '@esportsplus/data';\n" +
            'const built = v.build();\n'
        );

        // Asserts the file:line:col contract, not the harness's fixture file name.
        await expect(run).rejects.toThrow(/untransformed build call at .+\.ts:2:\d+/);
        await expect(run).rejects.toThrow(/@esportsplus\/data:/);
    });

    it('drives the scanner directly and reports file:line:col of the survivor', async () => {
        let { checker, program, sourceFile } = await compile(
            "import { validator as v } from '@esportsplus/data';\n" +
            'const built = v.build();\n'
        );

        let survivors = await findUntransformed(sourceFile, await receiver(checker, program), new Set());

        expect(survivors).toHaveLength(1);
        expect(survivors[0].method).toBe('build');
        expect(survivors[0].line).toBe(2);
        expect(survivors[0].column).toBeGreaterThan(0);
    });

    it('reports no survivors when every consumable site was consumed', async () => {
        let code =
                "import { validator } from '@esportsplus/data';\n" +
                'type User = { name: string };\n' +
                'const validate = validator.build<User>();\n',
            { checker, program, sourceFile } = await compile(code),
            consumed = new Set<ts.Node>();

        visitCalls(sourceFile, (node) => {
            if (ts.isCallExpression(node) && node.typeArguments && node.typeArguments.length > 0) {
                consumed.add(node);
            }
        });

        expect(await findUntransformed(sourceFile, await receiver(checker, program), consumed)).toHaveLength(0);
    });
});

describe('Post-build residue scan', () => {
    it('classifies the dirty fixture: surviving-call and stub-import classes', () => {
        let findings = scanBuildOutput(fixturesDir).filter(f => f.file.includes('residue-dirty'));

        expect(findings.some(f => f.kind === 'call')).toBe(true);
        expect(findings.some(f => f.kind === 'import')).toBe(true);
    });

    it('returns empty for the clean fixture', () => {
        let findings = scanBuildOutput(fixturesDir).filter(f => f.file.includes('residue-clean'));

        expect(findings).toHaveLength(0);
    });

    it('assertNoResidue throws listing every finding', () => {
        let all = scanBuildOutput(fixturesDir);

        expect(() => assertNoResidue(fixturesDir)).toThrow(/build output residue detected/);
        expect(() => assertNoResidue(fixturesDir)).toThrow(new RegExp(`${all.length} finding`));
    });
});


function visitCalls(node: ts.Node, callback: (node: ts.Node) => void): void {
    callback(node);

    node.forEachChild((child) => visitCalls(child, callback));
}
