import { generateEslintConfig } from '@companion-module/tools/eslint/config.mjs'

const config = await generateEslintConfig({
	enableTypescript: true,
})

export default [
	...config,
	{
		// allowImportingTsExtensions in tsconfig.json turns off the plugin's own .js to .ts mapping
		settings: { n: { typescriptExtensionMap: [['.ts', '.js']] } },
	},
	{
		files: ['src/**/__tests__/**/*.ts', 'src/**/*.spec.ts'],
		rules: {
			'n/no-unpublished-import': 'off',
		},
	},
	{
		// Command-line dev tools: exiting is how they end
		files: ['tools/**/*.ts'],
		rules: {
			'n/no-process-exit': 'off',
		},
	},
]
