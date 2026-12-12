#!/usr/bin/env ruby

require_relative 'scanner-pr-contract'
require 'open3'

C = ScannerPRContract

release = C.read_workflow('release.yml')
pr = C.read_workflow('scanner-pr-qualification.yml')

def clone(value)
  Marshal.load(Marshal.dump(value))
end

def reject(label)
  begin
    yield
  rescue ArgumentError
    puts "PASS: #{label}"
  else
    raise "Unexpected acceptance: #{label}"
  end
end

def steps(document)
  document.fetch('jobs').fetch('images').fetch('steps')
end

def find_step(document, name)
  steps(document).find { |step| step['name'] == name } ||
    raise("Missing fixture step: #{name}")
end

count = 0

yaml = C.parse(<<~YAML)
  on:
    pull_request: {}
  flag: false
  timeout: 85
  version: "0.77.0"
  run: |
    echo hello
YAML

raise 'YAML on key was coerced' unless
  yaml['on'] == {'pull_request' => {}}

raise 'Unexpected boolean mapping key' if
  yaml.key?(true)

raise 'Boolean value changed' unless
  yaml['flag'] == false

raise 'Integer value changed' unless
  yaml['timeout'] == 85

raise 'String value changed' unless
  yaml['version'] == '0.77.0'

raise 'Shell body changed' unless
  yaml['run'] == ('echo hello' + 10.chr)

puts 'PASS: workflow keys and scalar value types preserved'
count += 1

reject('Duplicate quoted/unquoted YAML key') do
  C.parse(['on: {}', "'on': {}"].join(10.chr) + 10.chr)
end
count += 1

reject('YAML aliases forbidden') do
  C.parse(['a: &anchor {}', 'b: *anchor'].join(10.chr) + 10.chr)
end
count += 1

reject('YAML merge keys forbidden') do
  C.parse(['a:', '  <<: {}'].join(10.chr) + 10.chr)
end
count += 1

# Confirm that AST normalization does not modify
# the actual RELEASE shell bodies or job values.
%w[release.yml scanner-pr-qualification.yml].each do |name|
  path = File.join(C::ROOT, '.github/workflows', name)
  original = Psych.safe_load(File.read(path))
  parsed = C.read_workflow(name)

  raise "Job contents changed: #{name}" unless
    parsed.fetch('jobs') == original.fetch('jobs')

  puts "PASS: actual job contents preserved #{name}"
  count += 1
end

C.validate_pr(pr)
selected = C.release_steps(release)

raise 'Wrong selected count' unless selected.length == 5

puts 'PASS: actual RELEASE and PR contracts'
count += 1

# Test every pairwise permutation of the five selected steps.
C::SELECTED.combination(2).each do |first, second|
  altered = clone(release)
  list = steps(altered)

  a = list.index { |step| step['name'] == first }
  b = list.index { |step| step['name'] == second }

  list[a], list[b] = list[b], list[a]

  reject("RELEASE reordered: #{first} / #{second}") do
    C.release_steps(altered)
  end

  count += 1
end

C::SELECTED.each do |name|
  altered = clone(release)

  steps(altered).delete_if { |step| step['name'] == name }

  reject("RELEASE missing step: #{name}") do
    C.release_steps(altered)
  end

  count += 1

  altered = clone(release)

  steps(altered) << clone(find_step(altered, name))

  reject("RELEASE duplicate step: #{name}") do
    C.release_steps(altered)
  end

  count += 1
end

{
  'if' => 'false',
  'continue-on-error' => true,
  'working-directory' => '/tmp',
  'shell' => 'sh',
  'env' => {'PATH' => '/tmp'},
  'timeout-minutes' => 1
}.each do |key, value|
  altered = clone(release)

  find_step(altered, C::SELECTED[3])[key] = value

  reject("RELEASE step override: #{key}") do
    C.release_steps(altered)
  end

  count += 1
end

{
  'if' => 'false',
  'continue-on-error' => true,
  'defaults' => {'run' => {'shell' => 'sh'}},
  'container' => 'alpine:latest'
}.each do |key, value|
  altered = clone(release)

  altered['jobs']['images'][key] = value

  reject("RELEASE job override: #{key}") do
    C.release_steps(altered)
  end

  count += 1
end

altered = clone(release)
altered['defaults'] = {'run' => {'shell' => 'sh'}}

reject('RELEASE inherited shell override') do
  C.release_steps(altered)
end
count += 1

altered = clone(release)
altered['jobs']['images']['env']['PATH'] = '/tmp'

reject('RELEASE inherited environment override') do
  C.release_steps(altered)
end
count += 1

altered = clone(release)

steps(altered).insert(
  2,
  {'name' => 'Unexpected prequalification step', 'run' => 'true'}
)

reject('Unexpected intervening RELEASE step') do
  C.release_steps(altered)
end
count += 1

altered = clone(release)
list = steps(altered)

login = list.index do |step|
  step.fetch('uses', '').start_with?('docker/login-action@')
end

list.insert(2, list.delete_at(login))

reject('Registry login before qualification') do
  C.release_steps(altered)
end
count += 1

altered = clone(release)
find_step(altered, C::SELECTED[3])['run'] =
  'echo ' + C.expression('github.sha')

reject('Embedded GitHub expression') do
  C.release_steps(altered)
end
count += 1

altered = clone(release)
find_step(altered, C::SELECTED[3])['run'] = 'echo "$TAG"'

reject('Unqualified RELEASE environment variable') do
  C.release_steps(altered)
end
count += 1

C::PATHS.each do |path|
  altered = clone(pr)

  altered['on']['pull_request']['paths'].delete(path)

  reject("Incomplete trigger: #{path}") do
    C.validate_pr(altered)
  end

  count += 1
end

%w[scanner images].each do |name|
  altered = clone(pr)
  altered['jobs'][name]['if'] = 'false'

  reject("Job-level skip: #{name}") do
    C.validate_pr(altered)
  end

  count += 1

  altered = clone(pr)
  altered['jobs'][name]['steps'].shift

  reject("Missing first fork guard: #{name}") do
    C.validate_pr(altered)
  end

  count += 1

  guard = pr['jobs'][name]['steps'].first.fetch('run')

  [
    ['sv3t0v1k/homecloud', true],
    ['external/homecloud', false],
    ['', false]
  ].each do |head_repo, allowed|
    output, status = Open3.capture2e(
      {
        'PR_HEAD_REPO' => head_repo,
        'GITHUB_REPOSITORY' => 'sv3t0v1k/homecloud'
      },
      'bash', '-eo', 'pipefail', '-c', guard
    )

    raise "Unexpected fork guard result: #{name}" unless
      status.success? == allowed

    raise "Unexpected fork PASS marker: #{name}" unless
      output.include?('SAME_REPOSITORY_PR_PASS') == allowed

    puts "PASS: actual fork guard #{name} #{head_repo.inspect}"
    count += 1
  end
end

altered = clone(pr)
altered['permissions']['packages'] = 'write'

reject('PR registry write permission') do
  C.validate_pr(altered)
end
count += 1

reject('Duplicate YAML key') do
  C.parse("jobs:\n  images:\n    if: true\n    if: false\n")
end
count += 1

# Preserve all earlier R-01 and R-02 tests.
# Exercise every step in both PR jobs.
%w[scanner images].each do |job_name|
  original = pr.fetch('jobs').fetch(job_name).fetch('steps')

  original.each_with_index do |step, index|
    label = "#{job_name}/#{index + 1}"

    altered = clone(pr)
    altered['jobs'][job_name]['steps'].delete_at(index)

    reject("PR step removed: #{label}") do
      C.validate_pr(altered)
    end
    count += 1

    {
      'if' => false,
      'continue-on-error' => true,
      'env' => {'PATH' => '/tmp'},
      'working-directory' => '/tmp'
    }.each do |key, value|
      altered = clone(pr)
      altered['jobs'][job_name]['steps'][index][key] = value

      reject("PR step override: #{label}/#{key}") do
        C.validate_pr(altered)
      end
      count += 1
    end

    altered = clone(pr)
    changed = altered['jobs'][job_name]['steps'][index]

    if step.key?('run')
      changed['run'] = 'true'
    else
      changed['uses'] =
        step.fetch('uses').split('@').first + '@' + '0' * 40
    end

    reject("PR step behavior changed: #{label}") do
      C.validate_pr(altered)
    end
    count += 1

    if index + 1 < original.length
      altered = clone(pr)
      list = altered['jobs'][job_name]['steps']

      list[index], list[index + 1] =
        list[index + 1], list[index]

      reject("PR steps reordered: #{label}") do
        C.validate_pr(altered)
      end
      count += 1
    end
  end
end

altered = clone(pr)
altered['defaults'] = {'run' => {'shell' => 'sh'}}

reject('PR inherited shell override') do
  C.validate_pr(altered)
end
count += 1

altered = clone(pr)
altered['jobs']['images']['defaults'] = {
  'run' => {'shell' => 'sh'}
}

reject('PR inherited job shell override') do
  C.validate_pr(altered)
end
count += 1

# Check every omitted RELEASE step, including action
# pins, inputs, shell commands and environment.
original = steps(release).take(C.release_prefix.length)

original.each_with_index do |step, index|
  next if C::SELECTED.include?(step['name'])

  label = C.identity(step)

  altered = clone(release)
  changed = steps(altered)[index]

  changed['env'] = changed.fetch('env', {}).merge(
    'PATH' => '/tmp'
  )

  reject("RELEASE omitted step environment: #{label}") do
    C.release_steps(altered)
  end
  count += 1

  altered = clone(release)
  changed = steps(altered)[index]

  if step.key?('run')
    changed['run'] = 'false'
  else
    changed['uses'] =
      step.fetch('uses').split('@').first + '@' + '0' * 40
  end

  reject("RELEASE omitted step behavior: #{label}") do
    C.release_steps(altered)
  end
  count += 1

  if step.key?('with')
    step.fetch('with').keys.each do |key|
      altered = clone(release)
      steps(altered)[index]['with'][key] = 'unexpected'

      reject("RELEASE action input: #{label}/#{key}") do
        C.release_steps(altered)
      end
      count += 1
    end
  end
end

# Both directions of the RELEASE shell-mode change
# must be rejected, even if the script body is unchanged.
C::SELECTED.each do |name|
  altered = clone(release)
  changed = find_step(altered, name)

  if changed.key?('shell')
    changed.delete('shell')
  else
    changed['shell'] = 'bash'
  end

  reject("RELEASE shell mode changed: #{name}") do
    C.release_steps(altered)
  end
  count += 1
end

# Exercise the actual PR wrapper commands without running
# production scripts or creating a second checkout.
wrappers = [
  'Minimize hosted runner',
  'Minimize standalone publication environment',
  'Install checksum-pinned publication tools',
  'Qualify actual static publication environment',
  'Verify qualified publication environment'
]

wrappers.each_with_index do |name, index|
  run = find_step(pr, name).fetch('run')

  target = '"$RUNNER_TEMP/canonical-release-qualification/' +
    (index + 1).to_s + '.sh"'

  expected_shell = if index == 1
                     'bash --noprofile --norc -eo pipefail'
                   else
                     'bash -e'
                   end

  raise "Unexpected shell invocation: #{name}" unless
    run.include?(expected_shell + ' ' + target)

  raise "Ambiguous shell target: #{name}" unless
    run.scan(Regexp.new(Regexp.escape(target))).length == 1

  [
    ['false | true', index != 1],
    ['false', false]
  ].each do |fixture, expected_success|
    command = run.sub(target) { "-c '#{fixture}'" }

    output, status = Open3.capture2e(
      {
        'SHELLOPTS' => nil,
        'BASHOPTS' => nil,
        'BASH_ENV' => nil
      },
      'bash',
      '--noprofile',
      '--norc',
      '-eo',
      'pipefail',
      '-c',
      command
    )

    raise "Shell semantics mismatch: #{name}" unless
      status.success? == expected_success

    if index == 4
      raise 'Invalid final PASS marker' unless
        output.include?('PUBLICATION_ENVIRONMENT_PR_PASS') ==
          expected_success
    end

    puts "PASS: actual shell wrapper #{name}: #{fixture}"
    count += 1
  end
end

# Verify that normalization is independent of mapping
# key order, but preserves execution sequence.
reversed = pr.to_a.reverse.to_h

raise 'Canonical map ordering mismatch' unless
  C.contract_sha256(reversed) == C.contract_sha256(pr)

C.validate_pr(reversed)
count += 1

puts 'COMPLETE_EXECUTION_CONTRACT_TESTS_PASS'

puts "SCANNER_PR_CONTRACT_TESTS_PASS: #{count}"
