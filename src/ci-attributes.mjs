// Run attributes discovered from the CI environment.
//
// Seven providers, each identified by a variable it sets and nobody else does.
// This is the part of the reporter most likely to grow, which is why it has its
// own file: a new provider is one block here and nothing else.

/**
 * Auto-detect CI/CD environment variables from common providers.
 * Returns a flat key-value object using attribute names that the
 * M00N Report recognizes on a launch card (branch, commit, pipeline, etc.).
 * User-provided attributes always take precedence over auto-detected ones.
 */
export function detectCIAttributes(env = process.env) {
  const attrs = {};

  if (env.GITHUB_ACTIONS) {
    if (env.GITHUB_WORKFLOW)    attrs.pipeline = env.GITHUB_WORKFLOW;
    if (env.GITHUB_RUN_NUMBER)  attrs.build_number = env.GITHUB_RUN_NUMBER;
    if (env.GITHUB_SHA)         attrs.commit = env.GITHUB_SHA;
    // A pull request is built from "12/merge"; its own branch is the head
    if (env.GITHUB_HEAD_REF)    attrs.branch = env.GITHUB_HEAD_REF;
    else if (env.GITHUB_REF_NAME) attrs.branch = env.GITHUB_REF_NAME;
    else if (env.GITHUB_REF)    attrs.branch = env.GITHUB_REF.replace(/^refs\/heads\//, '');
    if (env.GITHUB_EVENT_NAME)  attrs.trigger = env.GITHUB_EVENT_NAME;
    if (env.GITHUB_ACTOR)       attrs.triggered_by = env.GITHUB_ACTOR;
    if (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
      attrs.build_url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    }
  } else if (env.GITLAB_CI) {
    if (env.CI_PIPELINE_NAME)     attrs.pipeline = env.CI_PIPELINE_NAME;
    if (env.CI_PIPELINE_ID)       attrs.build_number = env.CI_PIPELINE_ID;
    if (env.CI_PIPELINE_URL)      attrs.build_url = env.CI_PIPELINE_URL;
    if (env.CI_PIPELINE_SOURCE)   attrs.trigger = env.CI_PIPELINE_SOURCE;
    if (env.CI_COMMIT_SHA)        attrs.commit = env.CI_COMMIT_SHA;
    if (env.CI_COMMIT_REF_NAME)   attrs.branch = env.CI_COMMIT_REF_NAME;
    if (env.CI_JOB_URL)           attrs.ci_job_url = env.CI_JOB_URL;
    if (env.CI_GITLAB_USER_LOGIN) attrs.triggered_by = env.CI_GITLAB_USER_LOGIN;
  } else if (env.JENKINS_URL) {
    if (env.JOB_NAME)      attrs.pipeline = env.JOB_NAME;
    if (env.BUILD_NUMBER)  attrs.build_number = env.BUILD_NUMBER;
    if (env.BUILD_URL)     attrs.build_url = env.BUILD_URL;
    if (env.GIT_COMMIT)    attrs.commit = env.GIT_COMMIT;
    if (env.CHANGE_BRANCH) attrs.branch = env.CHANGE_BRANCH; // BRANCH_NAME of a pull request is "PR-12"
    else if (env.BRANCH_NAME) attrs.branch = env.BRANCH_NAME;
    else if (env.GIT_BRANCH) attrs.branch = env.GIT_BRANCH;
  } else if (env.BITBUCKET_PIPELINE_UUID) {
    if (env.BITBUCKET_BUILD_NUMBER) attrs.build_number = env.BITBUCKET_BUILD_NUMBER;
    if (env.BITBUCKET_COMMIT)       attrs.commit = env.BITBUCKET_COMMIT;
    if (env.BITBUCKET_BRANCH)       attrs.branch = env.BITBUCKET_BRANCH;
    if (env.BITBUCKET_REPO_SLUG && env.BITBUCKET_WORKSPACE && env.BITBUCKET_BUILD_NUMBER) {
      attrs.build_url = `https://bitbucket.org/${env.BITBUCKET_WORKSPACE}/${env.BITBUCKET_REPO_SLUG}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}`;
    }
  } else if (env.TF_BUILD) {
    if (env.BUILD_DEFINITIONNAME) attrs.pipeline = env.BUILD_DEFINITIONNAME;
    if (env.BUILD_BUILDNUMBER)    attrs.build_number = env.BUILD_BUILDNUMBER;
    if (env.BUILD_SOURCEVERSION)  attrs.commit = env.BUILD_SOURCEVERSION;
    const branch = env.SYSTEM_PULLREQUEST_SOURCEBRANCH || env.BUILD_SOURCEBRANCH;
    if (branch)                   attrs.branch = branch.replace(/^refs\/heads\//, '');
    if (env.BUILD_REASON)         attrs.trigger = env.BUILD_REASON;
    if (env.SYSTEM_TEAMFOUNDATIONSERVERURI && env.SYSTEM_TEAMPROJECT && env.BUILD_BUILDID) {
      attrs.build_url = `${env.SYSTEM_TEAMFOUNDATIONSERVERURI}${env.SYSTEM_TEAMPROJECT}/_build/results?buildId=${env.BUILD_BUILDID}`;
    }
  } else if (env.CIRCLECI) {
    if (env.CIRCLE_WORKFLOW_JOB_NAME) attrs.pipeline = env.CIRCLE_WORKFLOW_JOB_NAME;
    if (env.CIRCLE_BUILD_NUM)         attrs.build_number = env.CIRCLE_BUILD_NUM;
    if (env.CIRCLE_BUILD_URL)         attrs.build_url = env.CIRCLE_BUILD_URL;
    if (env.CIRCLE_SHA1)              attrs.commit = env.CIRCLE_SHA1;
    if (env.CIRCLE_BRANCH)            attrs.branch = env.CIRCLE_BRANCH;
    if (env.CIRCLE_USERNAME)          attrs.triggered_by = env.CIRCLE_USERNAME;
  } else if (env.TRAVIS) {
    if (env.TRAVIS_BUILD_NUMBER) attrs.build_number = env.TRAVIS_BUILD_NUMBER;
    if (env.TRAVIS_BUILD_WEB_URL) attrs.build_url = env.TRAVIS_BUILD_WEB_URL;
    if (env.TRAVIS_COMMIT)       attrs.commit = env.TRAVIS_COMMIT;
    // TRAVIS_BRANCH of a pull request is the branch it goes into
    if (env.TRAVIS_PULL_REQUEST_BRANCH) attrs.branch = env.TRAVIS_PULL_REQUEST_BRANCH;
    else if (env.TRAVIS_BRANCH)  attrs.branch = env.TRAVIS_BRANCH;
    if (env.TRAVIS_EVENT_TYPE)   attrs.trigger = env.TRAVIS_EVENT_TYPE;
  }

  return attrs;
}
