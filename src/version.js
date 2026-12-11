'use strict'

const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function compareTags (a, b) {
    const left = a.slice(1).split('.').map(Number)
    const right = b.slice(1).split('.').map(Number)
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

module.exports = { stableTag, compareTags }
