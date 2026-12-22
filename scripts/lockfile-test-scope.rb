require 'json'
require 'psych'

DEPENDENCIES = %w[dependencies devDependencies optionalDependencies].freeze
NAME = /(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+/
VERSION = /\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?/
ID = /#{NAME}@#{VERSION}/
REGISTRY_SPECIFIER = /\A(?:\*|(?:\^|>=)?(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})\z/
# 64 bytes use 86 base64 characters and two pads. Only two bits in the last character carry data.
SHA512_INTEGRITY = /\Asha512-[A-Za-z0-9+\/]{85}[AQgw]==\z/
# Only explicit peer names are inspectable. A hashed/opaque peer suffix is not.
PEERS = /(?<peer>\(#{ID}\g<peer>*\)){0}/
SNAPSHOT_ID = /\A#{ID}#{PEERS}\g<peer>*\z/

# Prove only one kind of edit: an exclusive direct registry leaf changes version.
# Everything else, including shared/transitive changes, goes back to full CI.
def require_proof(condition)
  raise ArgumentError, 'Cannot prove exclusive lockfile change' unless condition
end

def check_yaml(node)
  require_proof(!node.respond_to?(:anchor) || !node.anchor)
  require_proof(!node.respond_to?(:tag) || !node.tag)
  if node.is_a?(Psych::Nodes::Mapping)
    keys = node.children.each_slice(2).map(&:first)
    require_proof(keys.all? { |key| key.is_a?(Psych::Nodes::Scalar) && key.value != '<<' })
    require_proof(keys.map(&:value).uniq.size == keys.size)
  end
  node.children&.each { |child| check_yaml(child) }
end

def mapping?(value, keys)
  value.is_a?(Hash) && (value.keys - keys).empty?
end

def mentions?(node, name)
  return node.value.include?(name) if node.is_a?(Psych::Nodes::Scalar)

  node.children.any? { |child| mentions?(child, name) }
end

def read_lock(text)
  tree = Psych.parse_stream(text)
  require_proof(tree.children.size == 1 && tree.children.first.version.empty?)
  check_yaml(tree)
  lock = Psych.safe_load(text)
  require_proof(lock.keys.sort == %w[importers lockfileVersion packages settings snapshots])
  require_proof(lock['lockfileVersion'] == '9.0')
  require_proof(lock['settings'] == { 'autoInstallPeers' => true, 'excludeLinksFromLockfile' => false })
  importers, packages, snapshots = lock.values_at('importers', 'packages', 'snapshots')
  require_proof([importers, packages, snapshots].all? { |section| section.is_a?(Hash) })
  require_proof(importers.key?('.'))
  packages.each do |id, record|
    require_proof(/\A#{ID}\z/.match?(id))
    require_proof(mapping?(record, %w[resolution hasBin peerDependencies peerDependenciesMeta engines cpu os libc deprecated]))
    resolution = record['resolution']
    require_proof(mapping?(resolution, %w[integrity tarball]) && resolution.values.all? { |value| value.is_a?(String) })
    require_proof(SHA512_INTEGRITY.match?(resolution['integrity']))
    require_proof(record.fetch('peerDependencies', {}).is_a?(Hash))
    require_proof(record.fetch('peerDependenciesMeta', {}).values.all? { |meta| mapping?(meta, %w[optional]) })
  end
  snapshots.each do |id, snapshot|
    require_proof(SNAPSHOT_ID.match?(id) && packages.key?(id.split('(', 2).first))
    require_proof(mapping?(snapshot, %w[dependencies optionalDependencies transitivePeerDependencies optional]))
    peers = snapshot.fetch('transitivePeerDependencies', [])
    require_proof(peers.is_a?(Array) && peers.all? { |name| name.is_a?(String) && /\A#{NAME}\z/.match?(name) })
    snapshot.slice('dependencies', 'optionalDependencies').each_value do |edges|
      require_proof(edges.is_a?(Hash))
      edges.each { |name, ref| require_proof(ref.is_a?(String) && snapshots.key?("#{name}@#{ref}")) }
    end
  end
  importers.each_value do |importer|
    require_proof(mapping?(importer, DEPENDENCIES))
    importer.each_value do |edges|
      require_proof(edges.is_a?(Hash))
      edges.each do |name, edge|
        require_proof(mapping?(edge, %w[specifier version]))
        specifier, ref = edge.values_at('specifier', 'version')
        require_proof(specifier.is_a?(String) && REGISTRY_SPECIFIER.match?(specifier))
        require_proof(ref.is_a?(String) && snapshots.key?("#{name}@#{ref}"))
      end
    end
  end
  [tree, importers, packages, snapshots]
end

def changed_keys(before, after)
  (before.keys | after.keys).select { |key| before[key] != after[key] }
end

def remove_entry(node, *path)
  key = path.shift
  index = (0...node.children.length).step(2).find { |i| node.children[i].value == key }
  require_proof(index)
  if path.empty?
    node.children.slice!(index, 2)
  else
    remove_entry(node.children[index + 1], *path)
  end
end

before, after = JSON.parse(STDIN.read).map { |text| read_lock(text) }
trees, importers, packages, snapshots = [before, after].transpose
owners = changed_keys(*importers)
require_proof(owners.size == 1)
owner = %r{\Apackages/([a-zA-Z0-9._-]+)\z}.match(owners.first)
require_proof(owner)
changed_importers = importers.map { |entry| entry.fetch(owner[0]) }
fields = changed_keys(*changed_importers)
require_proof(fields.size == 1)
field = fields.first
edges = changed_importers.map { |entry| entry.fetch(field) }
names = changed_keys(*edges)
require_proof(names.size == 1 && /\A#{NAME}\z/.match?(names.first))
name = names.first
versions = edges.map { |edge| edge.fetch(name).fetch('version') }
require_proof(versions.uniq.size == 2 && versions.all? { |version| /\A#{VERSION}\z/.match?(version) })

versions.each_with_index do |version, i|
  id = "#{name}@#{version}"
  record = packages[i].fetch(id)
  require_proof(snapshots[i].fetch(id) == {} && mapping?(record, %w[resolution engines]))
  require_proof(mapping?(record.fetch('resolution'), %w[integrity]))
  engines = record.fetch('engines', {})
  require_proof(mapping?(engines, %w[node]) && engines.values.all? { |engine| engine.is_a?(String) })
  root = trees[i].children.first.root
  remove_entry(root, 'importers', owner[0], field, name)
  remove_entry(root, 'packages', id)
  remove_entry(root, 'snapshots', id)
end

# Compare the parsed YAML including scalar quoting/type, not just the changed lines.
# Any remaining mention can be a second importer, a snapshot edge or a peer reference.
require_proof(trees[0].to_yaml == trees[1].to_yaml && !mentions?(trees[0], name))
puts owner[1]
