// Only accept specific name positions, not whole TS subtrees: e.g. `v as T`
// evaluates v, as do instantiations, assertions and non-null expressions.
function typeName(node, field) {
  return (node.type === 'TSTypeReference' && field === 'typeName')
    || (node.type === 'TSTypeQuery' && field === 'exprName')
    || (node.type === 'TSExpressionWithTypeArguments' && field === 'expression')
    || ((node.type === 'TSPropertySignature' || node.type === 'TSMethodSignature') && field === 'key');
}

// These names neither refer to nor shadow local bindings. Shorthand object
// properties still have a value, and computed keys are expressions.
function nonReference(node, field) {
  if (field === 'key' || field === 'property') return !node.computed;
  if (field === 'name' && (node.type === 'JSXOpeningElement' || node.type === 'JSXClosingElement')) {
    // <span> is a string tag. <span.Widget> still reads the local binding.
    return node.name.type === 'JSXIdentifier' && /^[a-z]/.test(node.name.name);
  }
  return field === 'label' || node.type === 'PrivateName' || node.type === 'MetaProperty'
    || (node.type === 'JSXAttribute' && field === 'name')
    || (node.type === 'TSQualifiedName' && field === 'right')
    || (node.type === 'TSImportType' && field === 'qualifier')
    || (node.type === 'ImportSpecifier' && field === 'imported');
}

export function implicitTypeImports(program) {
  const candidates = new Map();
  const stack = [];
  for (const node of program.body) {
    if (node.type !== 'ImportDeclaration') {
      stack.push(node);
    } else if (node.importKind !== 'type') {
      for (const spec of node.specifiers) {
        if (spec.importKind !== 'type') candidates.set(spec.local.name, false);
      }
    }
  }

  function useType(node) {
    // Only the root of a qualified name or a computed signature like [N.key]
    // is local. Fall back to normal traversal for e.g. typeof import('./x').T.
    while (node.type === 'TSQualifiedName') node = node.left;
    while (node.type === 'MemberExpression' && !node.computed) node = node.object;
    if (node.type !== 'Identifier') stack.push(node);
    else if (candidates.has(node.name)) candidates.set(node.name, true);
  }

  while (stack.length && candidates.size) {
    const node = stack.pop();
    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) stack.push(node.declaration);
      if (node.source) continue;
      for (const spec of node.specifiers) {
        if (node.exportKind === 'type' || spec.exportKind === 'type') useType(spec.local);
        else stack.push(spec.local);
      }
      continue;
    }
    // A value use or a possible shadow permanently vetoes the name. Babel 7
    // stores a type parameter's binding as a string, not an Identifier child.
    if (node.type === 'Identifier' || node.type === 'JSXIdentifier' || node.type === 'TSTypeParameter') {
      candidates.delete(node.name);
    }
    for (const field of Object.keys(node)) {
      const value = node[field];
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) stack.push(child);
      } else if (value?.type && !nonReference(node, field)) {
        if (typeName(node, field)) useType(value);
        else stack.push(value);
      }
    }
  }

  const result = new Set();
  for (const [name, used] of candidates) if (used) result.add(name);
  return result;
}
