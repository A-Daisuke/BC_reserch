// 公開API
export function calculate(x) {
  return validate(x) ? compute(x) : 0;
}

export function format(value) {
  return decorate(value);
}

export function unused(x) {
  return x * 2;
}

// 内部関数(エクスポートされていない)
function validate(x) {
  return checkRange(x);
}

function compute(x) {
  return x * factor();
}

function checkRange(x) {
  return x > 0;
}

function factor() {
  return 10;
}

function decorate(value) {
  return `[${value}]`;
}
