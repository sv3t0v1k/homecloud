#!/usr/bin/env ruby

require 'psych'
require 'digest'
require 'json'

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

  # Reviewed execution authority; update only through review.
  # Each digest covers the complete normalized step mapping.
  RELEASE_PREFIX_SHA256 = [
    '454a5fffdd70943135328debe5a6ebb5de8e7f20d6fceac6003a8acaca6c35f6', # actions/checkout
    'fed66458c9c7a4b680880e03d602db345b4364b71f56fbf7c40d15d31487d0eb', # Remove unused hosted .NET SDK before release workload; retain evidence
    'e88664baf73f9760533cf9fb7c5245bb3658d28ee0dc6a2d9f9802d19cca9734', # Minimize standalone publication environment
    'f3776cd34ae59e8061408c8c3b1dc0f4f01be04530b62a15252dd8c9661f5d17', # download:production-qualification-${{ github.run_attempt }}
    '45bc03ff7c67e51ff45e2da98cccfb8049f5d27aa05b129a821e06846c839485', # download:production-oci-backend-${{ github.run_attempt }}
    '80c1d6563641d8cdcf9dbcbb3266444f5ba87c0cde66f15499d501451202ce6c', # download:production-oci-frontend-${{ github.run_attempt }}
    '286f2205bbc4910fe557478ec2e60741c57ad4412015fd430421da41bcc96a7d', # download:offline-provenance-backend-${{ github.run_attempt }}
    '61fba9244a12d7b596bfa519aca5c503d78024e00526467135351458c65f33b3', # download:offline-provenance-frontend-${{ github.run_attempt }}
    '4b5b6023011b9ce4245b170f3a1f9381418b76455454f30367666915078ec44c', # id:names
    '1067839cd2baede6b9c6a96eb0eccccfbc29d718688bd3a2f3b249edce1115a0', # download:image-scan-backend-${{ github.run_attempt }}
    'c1fbc5a16eed8d6bee6473f808889bc1780a6f778fb2a259ec4805cd11446985', # download:image-scan-frontend-${{ github.run_attempt }}
    '5dfba50e0a05a9e53fabb0237f05780423fff79f4eff6a00fca5d037380575bb', # download:production-binding-backend-${{ github.run_attempt }}
    '0bf8b53a0ecae0c21e4cffa948fd4c55782ee8655550ca179f5b78e5af3ccb95', # download:production-binding-frontend-${{ github.run_attempt }}
    '2e1f193f33f11f673fe50b7e9f81903e90e998b5a7dd9262ea05ca60999c287e', # download:support-image-postgres-${{ github.run_attempt }}
    '9ab203fc9f0d200c73499c21015229d72e4e55cf8bc863f9bfd4048fbd198cc6', # download:support-image-ingress-${{ github.run_attempt }}
    'b4194493e63a06a7e90712535d18993d82a0b8d526f276d9fae18eec1fc2265c', # download:support-image-buildkit-${{ github.run_attempt }}
    '5666a481b7edf61851770e845d3228ccad7c74d73c16fbae7ef01fdbddcc7062', # Require RELEASE qualification v3
    '8e06bbdd86ae4fce16e9a5ad642d00a9c32853a59277a32794769f74a03a7e00', # Verify same-run qualified archives before registry access
    '783846301d900ceb35934adeba7e02d13e16a77738f0f0d9a9077e3817d15069', # Проверить происхождение support-образов до публикации
    'cb411b109410dc80d6a95f17c6146b5447d8a360e531a390e7937a9aa096794c', # Install checksum-pinned publication tools
    '314602f2ccc59fcfc6be8aaee4d84eff40b672228d4a4afb0c3fa2406c19b882', # Qualify actual static publication environment
    '07325bd2523e0a06dabb431a577052863f8a917ffd39e84b5d150f4de2525688', # upload:release-publication-environment-${{ github.run_attempt }}
    'a6fa49c1cf31bb79e956bd3029aac33ad8eb69e1a56b8e6e86f0ee648b6e56fd', # Recheck qualified publication environment before registry access
    '23e01b3b926f86f39043ea59268b06c957adc808915e80420ca66695fe548b44', # Recheck tag immediately before registry writes
    '8fed92ff8117bbeb0025ccf511004c21ce8e276e86995556829d47651a4bc9a9', # docker/login-action
    '53d882de75e87b584aff86c3937396e094110f51dab96a2e31b2eeedbff4a74c', # Publish the qualified archives without rebuilding
  ].freeze

  PR_WORKFLOW_SHA256 = 'a8a49ff03b0b9a510d2b2e1f285dd918112c3ec2a7d270dbeb944f0abe41a34d'.freeze


  def self.canonical_contract(value)
    case value
    when Hash
      value.keys.sort.each_with_object({}) do |key, result|
        result[key] = canonical_contract(value.fetch(key))
      end
    when Array
      value.map { |item| canonical_contract(item) }
    else
      value
    end
  end

  def self.contract_sha256(value)
    Digest::SHA256.hexdigest(
      JSON.generate(canonical_contract(value))
    )
  end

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

    require_contract(
      RELEASE_PREFIX_SHA256.length == prefix.length,
      'Incomplete RELEASE execution authority'
    )

    steps.take(prefix.length).each_with_index do |step, index|
      require_contract(
        contract_sha256(step) == RELEASE_PREFIX_SHA256.fetch(index),
        "RELEASE step execution drift: #{prefix.fetch(index)}"
      )
    end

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
      contract_sha256(workflow) == PR_WORKFLOW_SHA256,
      'PR qualification execution contract mismatch'
    )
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
