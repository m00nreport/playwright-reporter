import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectCIAttributes } from '../src/ci-attributes.mjs';

/**
 * The branch of a launch is the one a person works on. A CI builds a pull request
 * from a merge ref or names the target instead, and a launch filed under that can
 * be neither found by its branch nor started again on it.
 */

const pullRequests = {
  'GitHub Actions': {
    GITHUB_ACTIONS: 'true', GITHUB_REF_NAME: '12/merge', GITHUB_REF: 'refs/pull/12/merge', GITHUB_HEAD_REF: 'feature/x',
  },
  'Azure Pipelines': {
    TF_BUILD: 'True', BUILD_SOURCEBRANCH: 'refs/pull/12/merge', SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/feature/x',
  },
  Jenkins: { JENKINS_URL: 'http://ci', BRANCH_NAME: 'PR-12', CHANGE_BRANCH: 'feature/x' },
  Travis: { TRAVIS: 'true', TRAVIS_BRANCH: 'main', TRAVIS_PULL_REQUEST_BRANCH: 'feature/x' },
};

for (const [ci, env] of Object.entries(pullRequests)) {
  test(`${ci}: a pull request is filed under its own branch`, () => {
    assert.equal(detectCIAttributes(env).branch, 'feature/x');
  });
}

const pushes = {
  'GitHub Actions': { GITHUB_ACTIONS: 'true', GITHUB_REF_NAME: 'main', GITHUB_HEAD_REF: '' },
  'GitHub Actions without a ref name': { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main' },
  'Azure Pipelines': { TF_BUILD: 'True', BUILD_SOURCEBRANCH: 'refs/heads/main' },
  Jenkins: { JENKINS_URL: 'http://ci', BRANCH_NAME: 'main' },
  'Jenkins without a multibranch job': { JENKINS_URL: 'http://ci', GIT_BRANCH: 'main' },
  Travis: { TRAVIS: 'true', TRAVIS_BRANCH: 'main', TRAVIS_PULL_REQUEST_BRANCH: '' },
};

for (const [ci, env] of Object.entries(pushes)) {
  test(`${ci}: a push keeps the branch it was made to`, () => {
    assert.equal(detectCIAttributes(env).branch, 'main');
  });
}
