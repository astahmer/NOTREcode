// Adapted from T3 Code, MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
const SPEC_NAME = /[._]spec\.([^.]+)$/iu
const CODE_EXTENSION =
  /^(?:[cm]?[jt]sx?|[cm]?js|py|pyi|rb|go|rs|java|kt|kts|scala|groovy|cs|vb|php|swift|mm?|c|cc|cpp|cxx|h|hpp|dart|ex|exs|erl|clj|fs|fsx|pl|pm|r|lua|sh|bash|zsh|ps1|sql|vue|svelte)$/iu

const TEST_NAME =
  /(\.(?:test|e2e|eval|stories)\.[^.]+$|\.(?:test|spec)-d\.[cm]?[jt]sx?$|\.(?:cy|story)\.[cm]?[jt]sx?$|_tests?\.[^.]+$|^test_.+\.py$|^tests\.(?:py|rs)$|\.tftest\.(?:hcl|json)$|^conftest\.py$|^(?:vitest|jest)\.setup\.[^.]+$|\.bats$|\.feature$|\.robot$|\.tests\.ps1$)/iu

const CLASS_TEST_NAME = /Tests?\.(?:java|kt|kts|scala|groovy|cs|vb|php|swift|mm?)$/u
const CLASS_SPEC_NAME = /Spec\.(?:scala|groovy|kt|kts)$/u

const MOCK_NAME = /(\.snap$|\.(?:mocks?|fixtures?|stubs?|fakes?)\.[^.]+$|_(?:mocks?|fakes?)\.go$)/iu
const MOCK_PREFIX = /^(?:[Mm]ocks?|[Ff]ixtures?|[Ss]tubs?|[Ff]akes?)(?:[-_.A-Z]|$)/u
const JS_TEST_FIXTURE = /^test[-_]?fixtures?\.(?:[cm]?[jt]s|[jt]sx)$/iu
const DOTNET_SNAPSHOT_NAME = /\.(?:approved|verified)\.(?:cs|csv|html|json|md|sql|txt|xml|ya?ml)$/u

const STANDALONE_JS_TEST = /^(?:test|spec)\.([cm]?[jt]s|[jt]sx)$/iu
const TEST_DIRS = new Set(['__tests__', '__test__', 'cypress', 'e2e', 'evals', 'test', 'tests'])
const SPEC_DIRS = new Set(['spec', 'specs'])
const SPEC_DATA_DIRS = new Set(['cassettes', 'vcr_cassettes', 'support', 'dummy', 'factories'])
const MOCK_DIRS = new Set(['__fixtures__', '__mocks__', '__snapshots__', 'fakes', 'fixture', 'fixtures', 'mock', 'mocks', 'stubs', 'testdata', 'testfixtures'])
const DOC_OR_SCHEMA_NAME = /\.(?:md|mdx|rst|adoc|txt|ya?ml|json|proto|graphql)$/iu

const DOTNET_TEST_DIR = /\.(?:[A-Z][A-Za-z0-9]*)?Tests?$/u
const GRADLE_TEST_PATH = /(?:^|\/)src\/[a-z]\w*Test\/(?:(?:assets|groovy|java|kotlin|res|resources|scala)\/|AndroidManifest\.xml$)/u
const XCODE_TEST_PATH = /[^/]Tests\/.*\.(?:swift|mm?|h|plist)$/u

const CPP_FILE = /\.(?:cc|cpp|cxx|mm|h|hpp)$/iu
const CPP_UNITTEST_NAME = /_unittests?\.[^.]+$/iu
const CPP_CLASS_TEST_NAME = /Tests?\.(?:cc|cpp|cxx)$/u
const CPP_CLASS_TEST_DIR = /^(?:ut|ft|unittests|localtests)_/u

const inDir = (dirs: ReadonlyArray<string>, names: ReadonlySet<string>): boolean => dirs.some(dir => names.has(dir))

const isSpecTestName = (name: string): boolean => {
  const extension = SPEC_NAME.exec(name)?.[1]
  return extension !== undefined && CODE_EXTENSION.test(extension)
}

const inSpecDataDir = (dirs: ReadonlyArray<string>): boolean =>
  dirs.some((dir, index) => SPEC_DIRS.has(dir) && dirs.slice(index + 1).some(below => SPEC_DATA_DIRS.has(below)))

const isCppTest = (name: string, dirs: ReadonlyArray<string>): boolean =>
  CPP_FILE.test(name) &&
  (CPP_UNITTEST_NAME.test(name) || dirs.includes('unittests') || (CPP_CLASS_TEST_NAME.test(name) && dirs.some(dir => CPP_CLASS_TEST_DIR.test(dir))))

export const isTestFilePath = (path: string): boolean => {
  const segments = path.split('/')
  const name = segments.pop() ?? ''
  const dirs = segments.map(segment => segment.toLowerCase())
  const test =
    TEST_NAME.test(name) ||
    isSpecTestName(name) ||
    CLASS_TEST_NAME.test(name) ||
    CLASS_SPEC_NAME.test(name) ||
    STANDALONE_JS_TEST.test(name) ||
    inDir(dirs, TEST_DIRS) ||
    (inDir(dirs, SPEC_DIRS) && (!DOC_OR_SCHEMA_NAME.test(name) || inSpecDataDir(dirs))) ||
    segments.some(segment => DOTNET_TEST_DIR.test(segment)) ||
    GRADLE_TEST_PATH.test(path) ||
    XCODE_TEST_PATH.test(path) ||
    isCppTest(name, dirs)
  if (test) {
    return true
  }
  return MOCK_NAME.test(name) || DOTNET_SNAPSHOT_NAME.test(name) || MOCK_PREFIX.test(name) || JS_TEST_FIXTURE.test(name) || inDir(dirs, MOCK_DIRS)
}
