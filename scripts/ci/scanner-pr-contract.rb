#!/usr/bin/env ruby

require 'psych'
require 'digest'

module ScannerPRContract
  ROOT = File.expand_path('../..', __dir__)

  SELECTED = [
    'Remove unused hosted .NET SDK before release workload; retain evidence',
    'Minimize standalone publication environment',
    'Install checksum-pinned publication tools',
    'Qualify actual static publication environment',
    'Recheck qualified publication environment before registry access'
  ].freeze

  PATHS = [
    '.github/workflows/**',
    'scripts/ci/**'
  ].freeze

  PERMISSIONS = {
    'contents' => 'read',
    'packages' => 'read',
    'attestations' => 'read'
  }.freeze

  def self.require_contract(condition, message)
    raise ArgumentError, message unless condition
  end

  def self.expression(value)
    '$' + '{{ ' + value + ' }}'
  end

  # Psych.safe_load alone does not reject duplicate mapping keys.
  def self.check_yaml(node)
    case node
    when Psych::Nodes::Mapping
      seen = {}

      node.children.each_slice(2) do |key, value|
        require_contract(
          key.is_a?(Psych::Nodes::Scalar),
          'Complex YAML key forbidden'
        )

        require_contract(
          !seen.key?(key.value),
          "Duplicate YAML key: #{key.value}"
        )

        require_contract(
          key.tag.nil? ||
            key.tag == 'tag:yaml.org,2002:str',
          'Non-string YAML mapping key forbidden'
        )

        require_contract(
          key.value != '<<',
          'YAML merge key forbidden'
        )

        seen[key.value] = true

        # GitHub workflow mapping keys are strings.
        # Prevent YAML 1.1 coercion of on/off/yes/no.
        key.tag = 'tag:yaml.org,2002:str'
        key.plain = false
        key.quoted = true

        check_yaml(value)
      end

    when Psych::Nodes::Alias
      raise ArgumentError, 'YAML alias forbidden'

    else
      (node.children || []).each { |child| check_yaml(child) }
    end
  end

  def self.parse(source)
    ast = Psych.parse_stream(source)

    require_contract(
      ast.children.length == 1,
      'Exactly one YAML document required'
    )

    check_yaml(ast)

    # Preserve native scalar values while explicitly
    # retaining the original mapping keys as strings.
    Psych.safe_load(ast.to_yaml)
  end

  def self.read_workflow(name)
    parse(
      File.read(
        File.join(ROOT, '.github/workflows', name)
      )
    )
  end

  def self.download(name)
    "download:#{name}-#{expression('github.run_attempt')}"
  end

  def self.upload_name
    "release-publication-environment-#{expression('github.run_attempt')}"
  end

  def self.identity(step)
    return step['name'] if step.key?('name')

    action = step.fetch('uses', '').split('@', 2).first

    case action
    when 'actions/download-artifact'
      "download:#{step.fetch('with').fetch('name')}"
    when 'actions/upload-artifact'
      "upload:#{step.fetch('with').fetch('name')}"
    when 'actions/checkout', 'docker/login-action'
      action
    else
      step.key?('id') ? "id:#{step['id']}" : action
    end
  end

  def self.release_prefix
    [
      'actions/checkout',
      SELECTED[0],
      SELECTED[1],

      download('production-qualification'),
      download('production-oci-backend'),
      download('production-oci-frontend'),
      download('offline-provenance-backend'),
      download('offline-provenance-frontend'),

      'id:names',

      download('image-scan-backend'),
      download('image-scan-frontend'),
      download('production-binding-backend'),
      download('production-binding-frontend'),
      download('support-image-postgres'),
      download('support-image-ingress'),
      download('support-image-buildkit'),

      'Require RELEASE qualification v3',
      'Verify same-run qualified archives before registry access',
      'Проверить происхождение support-образов до публикации',

      SELECTED[2],
      SELECTED[3],

      "upload:#{upload_name}",

      SELECTED[4],

      'Recheck tag immediately before registry writes',
      'docker/login-action',
      'Publish the qualified archives without rebuilding'
    ]
  end

  def self.release_steps(release)
    require_contract(
      release.keys.sort ==
        %w[concurrency jobs name on permissions].sort,
      'Unexpected RELEASE workflow-level context'
    )

    job = release.fetch('jobs').fetch('images')

    require_contract(
      job.keys.sort ==
        %w[needs runs-on timeout-minutes permissions env steps].sort,
      'Unexpected RELEASE job execution context'
    )

    require_contract(
      job.fetch('runs-on') == 'ubuntu-24.04' &&
      job.fetch('timeout-minutes') == 85 &&
      job.fetch('needs').sort == %w[ci validate],
      'Unexpected RELEASE runner or dependencies'
    )

    require_contract(
      job.fetch('env') == {
        'TAG' => expression('inputs.tag'),
        'COMMIT' => expression('needs.validate.outputs.commit'),
        'TAG_OBJECT' => expression('needs.validate.outputs.tag_object')
      },
      'Unexpected RELEASE job environment'
    )

    require_contract(
      job.fetch('permissions') == {
        'contents' => 'read',
        'packages' => 'write',
        'attestations' => 'read'
      },
      'Unexpected RELEASE permissions'
    )

    steps = job.fetch('steps')
    ids = steps.map { |step| identity(step) }

    prefix = release_prefix

    # Refuse reordered, missing or newly inserted steps
    # before the first publication operation.
    require_contract(
      ids.take(prefix.length) == prefix,
      'RELEASE publication sequence mismatch'
    )

    SELECTED.each do |name|
      require_contract(
        ids.count(name) == 1,
        "Missing or ambiguous RELEASE step: #{name}"
      )
    end

    checkout = steps.first

    require_contract(
      checkout['uses'] ==
        'actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5' &&
      checkout['with'] == {
        'ref' => expression('needs.validate.outputs.commit'),
        'fetch-depth' => 0,
        'persist-credentials' => false
      },
      'Unexpected RELEASE checkout contract'
    )

    steps.take(prefix.length).each do |step|
      key = identity(step)

      require_contract(
        !step.key?('continue-on-error') &&
        !step.key?('working-directory'),
        "Unexpected execution override: #{key}"
      )

      if key == "upload:#{upload_name}"
        require_contract(
          step['if'] == 'always()' &&
          step.fetch('with')['if-no-files-found'] == 'error' &&
          step.fetch('with')['path'] == 'release-environment',
          'Unexpected RELEASE evidence upload contract'
        )
      else
        require_contract(
          !step.key?('if'),
          "Conditional RELEASE step: #{key}"
        )
      end
    end

    # Extract in actual RELEASE order, never in an
    # independently reconstructed execution order.
    selected = steps.select do |step|
      SELECTED.include?(step['name'])
    end

    require_contract(
      selected.map { |step| step['name'] } == SELECTED,
      'Selected RELEASE steps out of order'
    )

    selected.each do |step|
      name = step.fetch('name')

      require_contract(
        (step.keys - %w[name run shell]).empty?,
        "Unexpected step attributes: #{name}"
      )

      require_contract(
        !step.key?('shell') || step['shell'] == 'bash',
        "Unexpected shell: #{name}"
      )

      source = step.fetch('run')

      require_contract(
        source.is_a?(String) && !source.strip.empty?,
        "Missing shell source: #{name}"
      )

      require_contract(
        !source.include?('$' + '{' * 2),
        "Unexpected workflow expression: #{name}"
      )

      require_contract(
        !source.match?(/\$(?:\{)?(?:TAG|COMMIT|TAG_OBJECT)\b/),
        "Unqualified RELEASE environment dependency: #{name}"
      )
    end

    selected
  end

  def self.validate_pr(workflow)
    require_contract(
      workflow.fetch('permissions') == PERMISSIONS,
      'PR qualification must remain read-only'
    )

    trigger = workflow.fetch('on')

    require_contract(
      trigger.keys == ['pull_request'],
      'Unexpected PR qualification event'
    )

    event = trigger.fetch('pull_request')

    require_contract(
      event.fetch('branches') == %w[test main] &&
      event.fetch('paths') == PATHS &&
      event.keys.sort == %w[branches paths],
      'Incomplete PR qualification trigger coverage'
    )

    jobs = workflow.fetch('jobs')

    require_contract(
      jobs.keys.sort == %w[images scanner],
      'Incomplete qualification jobs'
    )

    jobs.each do |name, job|
      require_contract(
        !job.key?('if') &&
        !job.key?('continue-on-error') &&
        !job.key?('permissions') &&
        !job.key?('environment') &&
        job.fetch('runs-on') == 'ubuntu-24.04',
        "Unsafe PR job context: #{name}"
      )

      guard = job.fetch('steps').first || {}

      require_contract(
        guard['name'] == 'Require trusted same-repository PR' &&
        guard['shell'] == 'bash' &&
        !guard.key?('if') &&
        !guard.key?('continue-on-error') &&
        guard.fetch('env') == {
          'PR_HEAD_REPO' =>
            expression('github.event.pull_request.head.repo.full_name')
        } &&
        guard.fetch('run').include?(
          'test "$PR_HEAD_REPO" = "$GITHUB_REPOSITORY" || {'
        ) &&
        guard.fetch('run').include?('exit 1') &&
        guard.fetch('run').include?('SAME_REPOSITORY_PR_PASS'),
        "Missing explicit fork rejection: #{name}"
      )
    end

    require_contract(
      !workflow.to_s.include?('secrets.'),
      'Signing secrets forbidden'
    )

    true
  end

  def self.extract(steps, destination)
    # No output scripts are created before all contracts pass.
    Dir.mkdir(destination, 0700)

    steps.each_with_index do |step, index|
      source = step.fetch('run')
      target = File.join(destination, "#{index + 1}.sh")

      File.open(
        target,
        File::WRONLY | File::CREAT | File::EXCL,
        0700
      ) do |file|
        file.write(source)
      end

      puts "#{Digest::SHA256.hexdigest(source)} #{step.fetch('name')}"
    end

    puts 'CANONICAL_RELEASE_STEPS_PASS'
  end

  def self.main(args)
    release = read_workflow('release.yml')
    pr = read_workflow('scanner-pr-qualification.yml')

    validate_pr(pr)
    steps = release_steps(release)

    case args
    when ['--check']
      puts 'SCANNER_PR_CONTRACT_PASS'
    else
      require_contract(
        args.length == 2 && args.first == '--extract',
        'Expected --check or --extract DIRECTORY'
      )

      extract(steps, args.fetch(1))
    end
  end
end

if $PROGRAM_NAME == __FILE__
  ScannerPRContract.main(ARGV)
end
