package state

import (
	"bytes"
	"encoding/binary"
	"errors"
)

// SQLite recovery stops at the first damaged frame. A valid older database
// can still pass quick_check, so require every frame through the commit
// published by the writer. See sqlite.org/walformat.html and fileformat2.html.
func publishedLog(db, idx, wal []byte) ([]byte, error) {
	if idx == nil && wal == nil {
		return nil, nil
	}
	native, big := binary.NativeEndian, binary.BigEndian
	if len(idx) != 96 || wal == nil || !bytes.Equal(idx[:48], idx[48:]) ||
		native.Uint32(idx) != 3007000 || idx[12] != 1 ||
		!checksum(idx[:40], native, sums{}).matches(idx[40:], native) {
		return nil, errors.New("invalid WAL index")
	}
	frames := uint64(native.Uint32(idx[16:]))
	if frames == 0 {
		// A writer may already have spilled uncommitted pages.
		return nil, nil
	}
	if len(wal) < 32 || big.Uint32(wal[4:]) != 3007000 || !bytes.Equal(wal[16:24], idx[32:40]) || idx[13] != wal[3]&1 {
		return nil, errors.New("WAL and index disagree")
	}
	var order binary.ByteOrder
	switch big.Uint32(wal) {
	case 0x377f0682:
		order = binary.LittleEndian
	case 0x377f0683:
		order = binary.BigEndian
	default:
		return nil, errors.New("unknown WAL format")
	}
	page := uint64(big.Uint32(wal[8:]))
	if page < 512 || page > 65536 || page&(page-1) != 0 || frames > uint64(len(wal)-32)/(page+24) {
		return nil, errors.New("incomplete WAL")
	}
	// The database and index encode a 64 KiB page as 1 in a 16-bit field.
	encoded := uint16(page)
	if page == 65536 {
		encoded = 1
	}
	if len(db) < 100 || db[18] != 2 || db[19] != 2 || big.Uint16(db[16:]) != encoded || native.Uint16(idx[14:]) != encoded {
		return nil, errors.New("WAL does not match the database format")
	}
	sum := checksum(wal[:24], order, sums{})
	if !sum.matches(wal[24:], big) {
		return nil, errors.New("invalid WAL header")
	}
	end := 32 + frames*(page+24)
	for pos := uint64(32); pos < end; pos += page + 24 {
		frame := wal[pos : pos+page+24]
		sum = checksum(frame[:8], order, sum)
		sum = checksum(frame[24:], order, sum)
		if big.Uint32(frame) == 0 || !bytes.Equal(frame[8:16], wal[16:24]) || !sum.matches(frame[16:], big) {
			return nil, errors.New("invalid committed WAL frame")
		}
	}
	pages := big.Uint32(wal[end-page-20:])
	if pages == 0 || pages != native.Uint32(idx[20:]) || !sum.matches(idx[24:], native) {
		return nil, errors.New("WAL commit mismatch")
	}
	return wal[:end], nil
}

// SQLite's rolling checksum uses pairs of 32-bit words in file byte order.
type sums struct{ a, b uint32 }

func checksum(data []byte, order binary.ByteOrder, sum sums) sums {
	for len(data) >= 8 {
		sum.a += order.Uint32(data) + sum.b
		sum.b += order.Uint32(data[4:]) + sum.a
		data = data[8:]
	}
	return sum
}

func (sum sums) matches(data []byte, order binary.ByteOrder) bool {
	return order.Uint32(data) == sum.a && order.Uint32(data[4:]) == sum.b
}
