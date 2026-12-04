#!/usr/bin/env ruby

require 'psych'

# Read the YAML AST before converting mappings to hashes.
# Ordinary YAML loading silently loses duplicate keys.

def decode(node, path = '$')
  case node
  when Psych::Nodes::Scalar
    node.value
  when Psych::Nodes::Sequence
    node.children.each_with_index.map do |child, index|
      decode(child, "#{path}[#{index}]")
    end
  when Psych::Nodes::Mapping
    result = {}
    node.children.each_slice(2) do |key, value|
      raise "Complex YAML key: #{path}" unless key.is_a?(Psych::Nodes::Scalar)

      name = key.value

      if result.key?(name)
        raise "Duplicate YAML key: #{path}.#{name}"
      end

      result[name] = decode(value, "#{path}.#{name}")
    end
    result
  else
    raise "Unsupported YAML node: #{path}"
  end
end

def parse(source)
  docs = Psych.parse_stream(source).children
  raise 'Expected one YAML document' unless docs.length == 1

  decode(docs.first.root)
end

def check(condition, message)
  raise message unless condition
  puts "PASS: #{message}"
end

def workflow(name)
  parse(File.read(".github/workflows/#{name}.yml"))
end

begin
  parse("jobs:\n  publish:\n    if: first\n    if: second\n")
rescue RuntimeError => e
  raise unless e.message.include?('Duplicate YAML key')
else
  raise 'Duplicate YAML key accepted'
end

puts 'PASS: duplicate YAML key rejected'

catalog = workflow('update-catalog')
release = workflow('release')
test = workflow('ci-v2-fast')

jobs = catalog.fetch('jobs')

main_guard =
  "${{ github.repository == 'sv3t0v1k/homecloud' && " \
  "github.ref == 'refs/heads/main' && github.ref_protected && " \
  "(github.event_name == 'schedule' || " \
  "github.event_name == 'workflow_dispatch') }}"

publish = jobs.fetch('publish')

check(
  publish['if'] == main_guard &&
  publish['environment'] == 'homecloud-release-signing',
  'RELEASE catalogue signs only protected MAIN dispatch/schedule'
)

check(
  catalog.fetch('on').fetch('release').fetch('types') == ['published'],
  'Published release event retained'
)

route = jobs.fetch('dispatch-release-catalog')

check(
  route['if'] ==
    "${{ github.repository == 'sv3t0v1k/homecloud' && github.event_name == 'release' && github.ref_type == 'tag' }}",
  'Tag publication is routed without signing'
)

check(
  !route.key?('environment') &&
  !route.to_s.include?('secrets.') &&
  route.fetch('permissions') == {
    'contents' => 'read', 'actions' => 'write'
  } &&
  route.fetch('steps').any? { |s|
    s.fetch('run', '').include?('-f ref=main')
  },
  'Tag route dispatches MAIN without signing secrets'
)

renew_test = jobs.fetch('renew-test')

check(
  renew_test['if'] ==
    "${{ github.repository == 'sv3t0v1k/homecloud' && github.ref == 'refs/heads/test' && github.ref_protected && github.event_name == 'workflow_dispatch' }}" &&
  renew_test['environment'] == 'homecloud-test-signing',
  'TEST renewal remains restricted to protected TEST'
)

dispatch_test = jobs.fetch('dispatch-test-renewal')

check(
  dispatch_test['if'] ==
    "${{ github.repository == 'sv3t0v1k/homecloud' && github.ref == 'refs/heads/main' && github.ref_protected && github.event_name == 'schedule' }}" &&
  !dispatch_test.key?('environment') &&
  !dispatch_test.to_s.include?('secrets.') &&
  dispatch_test.fetch('steps').any? { |s|
    s.fetch('run', '').include?('-f ref=test')
  },
  'TEST renewal dispatch carries no signing secrets'
)

draft = release.fetch('jobs').fetch('draft')

check(
  draft['if'] ==
    "${{ github.repository == 'sv3t0v1k/homecloud' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected }}" &&
  draft['environment'] == 'homecloud-release-signing',
  'RELEASE draft signing restricted to protected MAIN'
)

release_secret = 'secrets.RELEASE_SIGNING_PRIVATE_KEY_B64'
test_secret = 'secrets.TEST_SIGNING_PRIVATE_KEY_B64'

check(
  jobs.select { |_, job|
    job.to_s.include?(release_secret)
  }.keys == ['publish'] &&
  release.fetch('jobs').select { |_, job|
    job.to_s.include?(release_secret)
  }.keys == ['draft'] &&
  !test.to_s.include?(release_secret),
  'No RELEASE secret in TEST or dispatch jobs'
)

check(
  !release.to_s.include?(test_secret) &&
  jobs.select { |_, job|
    job.to_s.include?(test_secret)
  }.keys == ['renew-test'],
  'TEST signing secret isolated from RELEASE'
)

puts 'SIGNING_WORKFLOW_CONTRACT_PASS'
